#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <unistd.h>
#include <stdatomic.h>

#define VK_TAP_SCRATCH_FRAMES 16384

typedef void (*VkTapAudioCallback)(
    void *ctx,
    const float *mono_samples,
    size_t count,
    uint32_t sample_rate
);

typedef struct VkMacProcessTap {
    AudioObjectID tap_id;
    AudioObjectID agg_device_id;
    AudioDeviceIOProcID io_proc_id;
    _Atomic uint32_t sample_rate;
    _Atomic uint32_t format_changed;
    _Atomic uint32_t is_float_pcm;
    float *scratch_buf;
    size_t scratch_cap;
    VkTapAudioCallback callback;
    void *ctx;
} VkMacProcessTap;

static OSStatus vk_tap_format_listener(
    AudioObjectID inObjectID,
    UInt32 inNumberAddresses,
    const AudioObjectPropertyAddress *inAddresses,
    void *inClientData
) {
    (void)inNumberAddresses;
    (void)inAddresses;
    VkMacProcessTap *tap = (VkMacProcessTap *)inClientData;
    if (!tap) return noErr;

    AudioStreamBasicDescription asbd;
    memset(&asbd, 0, sizeof(asbd));
    UInt32 asbdSize = sizeof(asbd);
    AudioObjectPropertyAddress fmtAddr = {
        kAudioTapPropertyFormat,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(inObjectID, &fmtAddr, 0, NULL, &asbdSize, &asbd) == noErr) {
        if (asbd.mSampleRate >= 8000.0 && asbd.mSampleRate <= 192000.0) {
            uint32_t nextRate = (uint32_t)asbd.mSampleRate;
            uint32_t prevRate = atomic_exchange_explicit(&tap->sample_rate, nextRate, memory_order_relaxed);
            if (prevRate != nextRate) {
                atomic_store_explicit(&tap->format_changed, 1, memory_order_release);
            }
        }
        uint32_t isFloat = (asbd.mFormatID == kAudioFormatLinearPCM &&
                            (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0 &&
                            asbd.mBitsPerChannel == 32) ? 1 : 0;
        atomic_store_explicit(&tap->is_float_pcm, isFloat, memory_order_release);
    }
    return noErr;
}

static void write_err(char *buf, size_t len, const char *msg) {
    if (!buf || len == 0) return;
    snprintf(buf, len, "%s", msg ? msg : "unknown error");
}

static OSStatus vk_tap_io_proc(
    AudioObjectID inDevice,
    const AudioTimeStamp *inNow,
    const AudioBufferList *inInputData,
    const AudioTimeStamp *inInputTime,
    AudioBufferList *outOutputData,
    const AudioTimeStamp *inOutputTime,
    void *inClientData
) {
    (void)inDevice;
    (void)inNow;
    (void)inInputTime;
    (void)outOutputData;
    (void)inOutputTime;

    VkMacProcessTap *tap = (VkMacProcessTap *)inClientData;
    if (!tap || !tap->callback || !inInputData || inInputData->mNumberBuffers == 0) {
        return noErr;
    }
    if (atomic_load_explicit(&tap->is_float_pcm, memory_order_acquire) == 0) {
        return noErr;
    }
    uint32_t sample_rate = atomic_load_explicit(&tap->sample_rate, memory_order_relaxed);
    float *mono = tap->scratch_buf;
    size_t cap = tap->scratch_cap;
    if (!mono || cap == 0) {
        return noErr;
    }

    if (inInputData->mNumberBuffers == 1) {
        const AudioBuffer *b = &inInputData->mBuffers[0];
        if (!b->mData || b->mDataByteSize < sizeof(float)) return noErr;
        UInt32 channels = b->mNumberChannels > 0 ? b->mNumberChannels : 1;
        size_t total_floats = b->mDataByteSize / sizeof(float);
        size_t frames = total_floats / channels;
        if (frames == 0) return noErr;

        const float *src = (const float *)b->mData;
        if (channels == 1) {
            tap->callback(tap->ctx, src, frames, sample_rate);
            return noErr;
        }

        float inv_ch = 1.0f / (float)channels;
        size_t offset = 0;
        while (offset < frames) {
            size_t chunk = frames - offset;
            if (chunk > cap) chunk = cap;
            for (size_t i = 0; i < chunk; i++) {
                float sum = 0.0f;
                size_t base = (offset + i) * channels;
                for (UInt32 c = 0; c < channels; c++) {
                    sum += src[base + c];
                }
                mono[i] = sum * inv_ch;
            }
            tap->callback(tap->ctx, mono, chunk, sample_rate);
            offset += chunk;
        }
        return noErr;
    }

    // Non-interleaved planar Float32 buffers（全程复用预分配缓冲，RT 线程零 malloc/free）
    UInt32 num_bufs = inInputData->mNumberBuffers;
    const AudioBuffer *first = &inInputData->mBuffers[0];
    if (!first->mData || first->mDataByteSize < sizeof(float)) return noErr;
    size_t frames = first->mDataByteSize / sizeof(float);
    if (frames == 0) return noErr;

    size_t offset = 0;
    while (offset < frames) {
        size_t chunk = frames - offset;
        if (chunk > cap) chunk = cap;
        memset(mono, 0, chunk * sizeof(float));

        UInt32 valid_planes = 0;
        for (UInt32 p = 0; p < num_bufs; p++) {
            const AudioBuffer *bp = &inInputData->mBuffers[p];
            if (!bp->mData || bp->mDataByteSize < frames * sizeof(float)) continue;
            const float *plane = (const float *)bp->mData + offset;
            for (size_t i = 0; i < chunk; i++) {
                mono[i] += plane[i];
            }
            valid_planes++;
        }
        if (valid_planes > 1) {
            float inv = 1.0f / (float)valid_planes;
            for (size_t i = 0; i < chunk; i++) {
                mono[i] *= inv;
            }
        }
        if (valid_planes > 0) {
            tap->callback(tap->ctx, mono, chunk, sample_rate);
        }
        offset += chunk;
    }
    return noErr;
}

VkMacProcessTap *vk_macos_tap_start(
    VkTapAudioCallback callback,
    void *ctx,
    char *err_buf,
    size_t err_buf_len
) {
    @autoreleasepool {
        if (!callback) {
            write_err(err_buf, err_buf_len, "无效的音频回调");
            return NULL;
        }
        if (@available(macOS 14.2, *)) {
            // 排除 Voice Kitchen 自身进程，避免回放本地录音时形成自环
            NSMutableArray<NSNumber *> *excludeProcs = [NSMutableArray array];
            pid_t myPid = getpid();
            AudioObjectID selfProcessObj = kAudioObjectUnknown;
            UInt32 propSize = sizeof(selfProcessObj);
            AudioObjectPropertyAddress pidAddr = {
                kAudioHardwarePropertyTranslatePIDToProcessObject,
                kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain
            };
            if (AudioObjectGetPropertyData(
                    kAudioObjectSystemObject,
                    &pidAddr,
                    sizeof(myPid),
                    &myPid,
                    &propSize,
                    &selfProcessObj) == noErr &&
                selfProcessObj != kAudioObjectUnknown) {
                [excludeProcs addObject:@(selfProcessObj)];
            }

            CATapDescription *tapDesc =
                [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:excludeProcs];
            tapDesc.UUID = [NSUUID UUID];
            tapDesc.name = @"Voice Kitchen System Audio Tap";
            tapDesc.muteBehavior = CATapUnmuted;
            tapDesc.privateTap = YES;

            AudioObjectID tapID = kAudioObjectUnknown;
            OSStatus status = AudioHardwareCreateProcessTap(tapDesc, &tapID);
            if (status != noErr || tapID == kAudioObjectUnknown) {
                char msg[256];
                snprintf(
                    msg,
                    sizeof(msg),
                    "创建 macOS 系统音频 Process Tap 失败 (OSStatus %d)，请在「系统设置 → 隐私与安全性 → 仅系统音频录制」授权 Voice Kitchen",
                    (int)status
                );
                write_err(err_buf, err_buf_len, msg);
                return NULL;
            }

            uint32_t sampleRate = 48000;
            uint32_t isFloatPcm = 1;
            AudioStreamBasicDescription asbd;
            memset(&asbd, 0, sizeof(asbd));
            UInt32 asbdSize = sizeof(asbd);
            AudioObjectPropertyAddress fmtAddr = {
                kAudioTapPropertyFormat,
                kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain
            };
            if (AudioObjectGetPropertyData(tapID, &fmtAddr, 0, NULL, &asbdSize, &asbd) == noErr) {
                if (asbd.mSampleRate >= 8000.0 && asbd.mSampleRate <= 192000.0) {
                    sampleRate = (uint32_t)asbd.mSampleRate;
                }
                isFloatPcm = (asbd.mFormatID == kAudioFormatLinearPCM &&
                              (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0 &&
                              asbd.mBitsPerChannel == 32) ? 1 : 0;
            }

            NSString *aggUID = [NSString stringWithFormat:@"com.voicekitchen.tap.%@", tapDesc.UUID.UUIDString];
            NSDictionary *aggDesc = @{
                @kAudioAggregateDeviceNameKey: @"Voice Kitchen System Tap",
                @kAudioAggregateDeviceUIDKey: aggUID,
                @kAudioAggregateDeviceIsPrivateKey: @YES,
                @kAudioAggregateDeviceIsStackedKey: @NO,
                @kAudioAggregateDeviceTapAutoStartKey: @YES,
                @kAudioAggregateDeviceTapListKey: @[
                    @{
                        @kAudioSubTapUIDKey: tapDesc.UUID.UUIDString,
                        @kAudioSubTapDriftCompensationKey: @YES,
                    }
                ],
            };

            AudioObjectID aggDeviceID = kAudioObjectUnknown;
            status = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggDesc, &aggDeviceID);
            if (status != noErr || aggDeviceID == kAudioObjectUnknown) {
                AudioHardwareDestroyProcessTap(tapID);
                char msg[256];
                snprintf(msg, sizeof(msg), "创建系统音频聚合采集设备失败 (OSStatus %d)", (int)status);
                write_err(err_buf, err_buf_len, msg);
                return NULL;
            }

            VkMacProcessTap *handle = (VkMacProcessTap *)calloc(1, sizeof(VkMacProcessTap));
            if (!handle) {
                AudioHardwareDestroyAggregateDevice(aggDeviceID);
                AudioHardwareDestroyProcessTap(tapID);
                write_err(err_buf, err_buf_len, "分配内存失败");
                return NULL;
            }
            handle->scratch_buf = (float *)calloc(VK_TAP_SCRATCH_FRAMES, sizeof(float));
            if (!handle->scratch_buf) {
                free(handle);
                AudioHardwareDestroyAggregateDevice(aggDeviceID);
                AudioHardwareDestroyProcessTap(tapID);
                write_err(err_buf, err_buf_len, "分配音频缓冲失败");
                return NULL;
            }
            handle->scratch_cap = VK_TAP_SCRATCH_FRAMES;
            handle->tap_id = tapID;
            handle->agg_device_id = aggDeviceID;
            atomic_init(&handle->sample_rate, sampleRate);
            atomic_init(&handle->format_changed, 0);
            atomic_init(&handle->is_float_pcm, isFloatPcm);
            handle->callback = callback;
            handle->ctx = ctx;

            AudioObjectAddPropertyListener(tapID, &fmtAddr, vk_tap_format_listener, handle);

            AudioDeviceIOProcID procID = NULL;
            status = AudioDeviceCreateIOProcID(aggDeviceID, vk_tap_io_proc, handle, &procID);
            if (status != noErr || !procID) {
                AudioObjectRemovePropertyListener(tapID, &fmtAddr, vk_tap_format_listener, handle);
                free(handle->scratch_buf);
                free(handle);
                AudioHardwareDestroyAggregateDevice(aggDeviceID);
                AudioHardwareDestroyProcessTap(tapID);
                char msg[256];
                snprintf(msg, sizeof(msg), "注册系统音频 IO 回调失败 (OSStatus %d)", (int)status);
                write_err(err_buf, err_buf_len, msg);
                return NULL;
            }
            handle->io_proc_id = procID;

            status = AudioDeviceStart(aggDeviceID, procID);
            if (status != noErr) {
                AudioDeviceDestroyIOProcID(aggDeviceID, procID);
                AudioObjectRemovePropertyListener(tapID, &fmtAddr, vk_tap_format_listener, handle);
                free(handle->scratch_buf);
                free(handle);
                AudioHardwareDestroyAggregateDevice(aggDeviceID);
                AudioHardwareDestroyProcessTap(tapID);
                char msg[256];
                snprintf(msg, sizeof(msg), "启动系统音频采集失败 (OSStatus %d)", (int)status);
                write_err(err_buf, err_buf_len, msg);
                return NULL;
            }

            return handle;
        } else {
            write_err(err_buf, err_buf_len, "macOS 原生系统内录需要 macOS 14.2 及以上版本");
            return NULL;
        }
    }
}

uint32_t vk_macos_tap_take_format_changed(VkMacProcessTap *tap) {
    if (!tap) return 0;
    return atomic_exchange_explicit(&tap->format_changed, 0, memory_order_acq_rel);
}

void vk_macos_tap_stop(VkMacProcessTap *tap) {
    if (!tap) return;
    if (@available(macOS 14.2, *)) {
        if (tap->tap_id != kAudioObjectUnknown) {
            AudioObjectPropertyAddress fmtAddr = {
                kAudioTapPropertyFormat,
                kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain
            };
            AudioObjectRemovePropertyListener(tap->tap_id, &fmtAddr, vk_tap_format_listener, tap);
        }
        if (tap->agg_device_id != kAudioObjectUnknown && tap->io_proc_id) {
            AudioDeviceStop(tap->agg_device_id, tap->io_proc_id);
            AudioDeviceDestroyIOProcID(tap->agg_device_id, tap->io_proc_id);
        }
        if (tap->agg_device_id != kAudioObjectUnknown) {
            AudioHardwareDestroyAggregateDevice(tap->agg_device_id);
        }
        if (tap->tap_id != kAudioObjectUnknown) {
            AudioHardwareDestroyProcessTap(tap->tap_id);
        }
    }
    if (tap->scratch_buf) {
        free(tap->scratch_buf);
        tap->scratch_buf = NULL;
    }
    free(tap);
}
