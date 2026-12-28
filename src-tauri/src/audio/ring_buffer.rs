use std::cell::UnsafeCell;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// 零依赖无锁固定容量环形缓冲（适用于实时音频回调生产者 + 后台消费者线程）：
/// - 实时回调路径零堆分配、零阻塞互斥锁；
/// - 附带非阻塞 `producer_busy` 原子保护，即便设备热切换瞬间存在极短并发回调重叠也不会产生数据竞争。
pub struct AudioRingBuffer {
    buf: Box<[UnsafeCell<f32>]>,
    mask: usize,
    head: AtomicUsize,
    tail: AtomicUsize,
    producer_busy: AtomicBool,
}

unsafe impl Sync for AudioRingBuffer {}
unsafe impl Send for AudioRingBuffer {}

impl AudioRingBuffer {
    pub fn with_capacity_pow2(min_capacity: usize) -> Self {
        let cap = min_capacity.max(1024).next_power_of_two();
        let mut vec = Vec::with_capacity(cap);
        for _ in 0..cap {
            vec.push(UnsafeCell::new(0.0_f32));
        }
        Self {
            buf: vec.into_boxed_slice(),
            mask: cap - 1,
            head: AtomicUsize::new(0),
            tail: AtomicUsize::new(0),
            producer_busy: AtomicBool::new(false),
        }
    }

    pub fn capacity(&self) -> usize {
        self.buf.len()
    }

    /// 实时线程非阻塞写入：若缓冲满则丢弃超出部分，绝不阻塞、绝不分配内存。
    pub fn push_slice(&self, samples: &[f32]) -> usize {
        if samples.is_empty() {
            return 0;
        }
        if self
            .producer_busy
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            return 0;
        }
        let cap = self.buf.len();
        let head = self.head.load(Ordering::Relaxed);
        let tail = self.tail.load(Ordering::Acquire);
        let used = head.wrapping_sub(tail);
        let free = cap.saturating_sub(used);
        let to_write = samples.len().min(free);
        for (i, &sample) in samples.iter().take(to_write).enumerate() {
            let slot = (head.wrapping_add(i)) & self.mask;
            unsafe {
                *self.buf[slot].get() = sample;
            }
        }
        self.head
            .store(head.wrapping_add(to_write), Ordering::Release);
        self.producer_busy.store(false, Ordering::Release);
        to_write
    }

    /// 消费者线程排空当前全部可用采样到目标 `Vec`。
    pub fn drain_into(&self, out: &mut Vec<f32>) -> usize {
        let tail = self.tail.load(Ordering::Relaxed);
        let head = self.head.load(Ordering::Acquire);
        let available = head.wrapping_sub(tail);
        if available == 0 {
            return 0;
        }
        out.reserve(available);
        for i in 0..available {
            let slot = (tail.wrapping_add(i)) & self.mask;
            let sample = unsafe { *self.buf[slot].get() };
            out.push(sample);
        }
        self.tail
            .store(tail.wrapping_add(available), Ordering::Release);
        available
    }

    pub fn clear(&self) {
        let head = self.head.load(Ordering::Acquire);
        self.tail.store(head, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::AudioRingBuffer;

    #[test]
    fn pushes_and_drains_across_wraparound_without_loss() {
        let rb = AudioRingBuffer::with_capacity_pow2(1024);
        assert_eq!(rb.capacity(), 1024);

        let batch1: Vec<f32> = (0..700).map(|i| i as f32).collect();
        assert_eq!(rb.push_slice(&batch1), 700);
        let mut out = Vec::new();
        assert_eq!(rb.drain_into(&mut out), 700);
        assert_eq!(out, batch1);

        // Wrap around capacity boundary
        let batch2: Vec<f32> = (700..1500).map(|i| i as f32).collect();
        assert_eq!(rb.push_slice(&batch2), 800);
        out.clear();
        assert_eq!(rb.drain_into(&mut out), 800);
        assert_eq!(out, batch2);

        // Overflow saturates cleanly without panicking
        let huge = vec![1.0_f32; 2000];
        assert_eq!(rb.push_slice(&huge), 1024);
        rb.clear();
        out.clear();
        assert_eq!(rb.drain_into(&mut out), 0);
    }
}
