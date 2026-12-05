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
    uint32_t sample_rate;
    VkTapAudioCallback callback;
    void *ctx;
} VkMacProcessTap;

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

    float stack_buf[4096];

    if (inInputData->mNumberBuffers == 1) {
        const AudioBuffer *b = &inInputData->mBuffers[0];
        if (!b->mData || b->mDataByteSize < sizeof(float)) return noErr;
        UInt32 channels = b->mNumberChannels > 0 ? b->mNumberChannels : 1;
        size_t total_floats = b->mDataByteSize / sizeof(float);
        size_t frames = total_floats / channels;
        if (frames == 0) return noErr;

        const float *src = (const float *)b->mData;
        if (channels == 1) {
            tap->callback(tap->ctx, src, frames, tap->sample_rate);
            return noErr;
        }

        float *mono = frames <= 4096 ? stack_buf : (float *)malloc(frames * sizeof(float));
        if (!mono) return noErr;
        float inv_ch = 1.0f / (float)channels;
        for (size_t i = 0; i < frames; i++) {
            float sum = 0.0f;
            for (UInt32 c = 0; c < channels; c++) {
                sum += src[i * channels + c];
            }
            mono[i] = sum * inv_ch;
        }
        tap->callback(tap->ctx, mono, frames, tap->sample_rate);
        if (mono != stack_buf) free(mono);
        return noErr;
    }

    // Non-interleaved planar Float32 buffers
    UInt32 num_bufs = inInputData->mNumberBuffers;
    const AudioBuffer *first = &inInputData->mBuffers[0];
    if (!first->mData || first->mDataByteSize < sizeof(float)) return noErr;
    size_t frames = first->mDataByteSize / sizeof(float);
    if (frames == 0) return noErr;

    float *mono = frames <= 4096 ? stack_buf : (float *)malloc(frames * sizeof(float));
    if (!mono) return noErr;
    memset(mono, 0, frames * sizeof(float));

    UInt32 valid_planes = 0;
    for (UInt32 p = 0; p < num_bufs; p++) {
        const AudioBuffer *bp = &inInputData->mBuffers[p];
        if (!bp->mData || bp->mDataByteSize < frames * sizeof(float)) continue;
        const float *plane = (const float *)bp->mData;
        for (size_t i = 0; i < frames; i++) {
            mono[i] += plane[i];
        }
        valid_planes++;
    }
    if (valid_planes > 1) {
        float inv = 1.0f / (float)valid_planes;
        for (size_t i = 0; i < frames; i++) {
            mono[i] *= inv;
        }
    }
    if (valid_planes > 0) {
        tap->callback(tap->ctx, mono, frames, tap->sample_rate);
    }
    if (mono != stack_buf) free(mono);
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
            AudioStreamBasicDescription asbd;
            memset(&asbd, 0, sizeof(asbd));
            UInt32 asbdSize = sizeof(asbd);
            AudioObjectPropertyAddress fmtAddr = {
                kAudioTapPropertyFormat,
                kAudioObjectPropertyScopeGlobal,
                kAudioObjectPropertyElementMain
            };
            if (AudioObjectGetPropertyData(tapID, &fmtAddr, 0, NULL, &asbdSize, &asbd) == noErr &&
                asbd.mSampleRate >= 8000.0 && asbd.mSampleRate <= 192000.0) {
                sampleRate = (uint32_t)asbd.mSampleRate;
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
            handle->tap_id = tapID;
            handle->agg_device_id = aggDeviceID;
            handle->sample_rate = sampleRate;
            handle->callback = callback;
            handle->ctx = ctx;

            AudioDeviceIOProcID procID = NULL;
            status = AudioDeviceCreateIOProcID(aggDeviceID, vk_tap_io_proc, handle, &procID);
            if (status != noErr || !procID) {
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

void vk_macos_tap_stop(VkMacProcessTap *tap) {
    if (!tap) return;
    if (@available(macOS 14.2, *)) {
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
    free(tap);
}
