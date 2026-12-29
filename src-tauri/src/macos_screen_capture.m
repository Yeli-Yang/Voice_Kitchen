#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void vk_run_on_main_sync(void (^block)(void)) {
    if ([NSThread isMainThread]) {
        block();
    } else {
        dispatch_sync(dispatch_get_main_queue(), block);
    }
}

bool vk_mac_has_screen_capture_permission(void) {
    return CGPreflightScreenCaptureAccess();
}

bool vk_mac_request_screen_capture_permission(void) {
    return CGRequestScreenCaptureAccess();
}

void vk_mac_free_cstr(char *ptr) {
    if (ptr != NULL) {
        free(ptr);
    }
}

/// 查询当前鼠标所在显示器的 CoreGraphics 逻辑坐标矩形、归一化鼠标坐标与 Z 序可见窗口列表（JSON 字符串）。
/// 返回值须由调用方使用 vk_mac_free_cstr 释放；失败返回 NULL。
char *vk_mac_query_display_and_windows_json(void) {
    __block char *result_cstr = NULL;

    vk_run_on_main_sync(^{
        @autoreleasepool {
            NSArray<NSScreen *> *screens = [NSScreen screens];
            if (screens.count == 0) {
                return;
            }

            // Cocoa 坐标系原点在主屏左下角，CoreGraphics 坐标系原点在主屏左上角
            CGFloat primaryHeight = screens[0].frame.size.height;
            NSPoint mouseCocoa = [NSEvent mouseLocation];
            CGPoint mouseCG = CGPointMake(mouseCocoa.x, primaryHeight - mouseCocoa.y);

            NSScreen *targetScreen = screens[0];
            CGRect targetBounds = CGRectZero;
            BOOL found = NO;

            for (NSScreen *screen in screens) {
                NSNumber *num = [screen.deviceDescription objectForKey:@"NSScreenNumber"];
                if (!num) continue;
                CGDirectDisplayID did = (CGDirectDisplayID)[num unsignedIntValue];
                CGRect bounds = CGDisplayBounds(did);
                if (CGRectContainsPoint(bounds, mouseCG)) {
                    targetScreen = screen;
                    targetBounds = bounds;
                    found = YES;
                    break;
                }
            }

            if (!found) {
                targetScreen = [NSScreen mainScreen] ?: screens[0];
                NSNumber *num = [targetScreen.deviceDescription objectForKey:@"NSScreenNumber"];
                CGDirectDisplayID did = num ? (CGDirectDisplayID)[num unsignedIntValue] : CGMainDisplayID();
                targetBounds = CGDisplayBounds(did);
            }

            if (targetBounds.size.width <= 0.0 || targetBounds.size.height <= 0.0) {
                return;
            }

            double monX = (double)targetBounds.origin.x;
            double monY = (double)targetBounds.origin.y;
            double monW = (double)targetBounds.size.width;
            double monH = (double)targetBounds.size.height;

            double initCursorX = (mouseCG.x - monX) / monW;
            double initCursorY = (mouseCG.y - monY) / monH;
            if (initCursorX < 0.0) initCursorX = 0.0;
            if (initCursorX > 1.0) initCursorX = 1.0;
            if (initCursorY < 0.0) initCursorY = 0.0;
            if (initCursorY > 1.0) initCursorY = 1.0;

            pid_t selfPid = getpid();
            NSMutableArray<NSDictionary *> *windowsArr = [NSMutableArray arrayWithCapacity:32];
            CFArrayRef windowList = CGWindowListCopyWindowInfo(
                kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
                kCGNullWindowID
            );

            if (windowList != NULL) {
                NSArray *nsList = (__bridge NSArray *)windowList;
                uint32_t zCounter = 0;
                for (NSDictionary *info in nsList) {
                    if (windowsArr.count >= 40) break;

                    NSNumber *layerNum = info[(id)kCGWindowLayer];
                    if (layerNum && [layerNum integerValue] != 0) {
                        continue;
                    }
                    NSNumber *alphaNum = info[(id)kCGWindowAlpha];
                    if (alphaNum && [alphaNum doubleValue] <= 0.01) {
                        continue;
                    }

                    NSString *ownerName = info[(id)kCGWindowOwnerName] ?: @"";
                    NSString *winName = info[(id)kCGWindowName] ?: @"";
                    NSNumber *ownerPid = info[(id)kCGWindowOwnerPID];
                    if (ownerPid && (pid_t)[ownerPid intValue] == selfPid) {
                        if ([winName containsString:@"悬浮窗"] || [winName containsString:@"截屏"]) {
                            continue;
                        }
                    }

                    NSDictionary *boundsDict = info[(id)kCGWindowBounds];
                    if (![boundsDict isKindOfClass:[NSDictionary class]]) {
                        continue;
                    }
                    CGRect winRect = CGRectZero;
                    if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)boundsDict, &winRect)) {
                        continue;
                    }

                    CGRect clipped = CGRectIntersection(winRect, targetBounds);
                    if (CGRectIsNull(clipped) || CGRectIsEmpty(clipped)) {
                        continue;
                    }
                    if (clipped.size.width < 24.0 || clipped.size.height < 24.0) {
                        continue;
                    }

                    NSString *title = @"";
                    if (ownerName.length > 0 && winName.length > 0 && ![winName isEqualToString:ownerName]) {
                        title = [NSString stringWithFormat:@"%@ · %@", ownerName, winName];
                    } else if (winName.length > 0) {
                        title = winName;
                    } else if (ownerName.length > 0) {
                        title = ownerName;
                    }
                    if (title.length == 0) {
                        continue;
                    }

                    double nx = (clipped.origin.x - monX) / monW;
                    double ny = (clipped.origin.y - monY) / monH;
                    double nw = clipped.size.width / monW;
                    double nh = clipped.size.height / monH;

                    [windowsArr addObject:@{
                        @"x": @(nx),
                        @"y": @(ny),
                        @"width": @(nw),
                        @"height": @(nh),
                        @"title": title,
                        @"windowZ": @(zCounter),
                    }];
                    zCounter += 1;
                }
                CFRelease(windowList);
            }

            NSDictionary *payload = @{
                @"monX": @(monX),
                @"monY": @(monY),
                @"monW": @(monW),
                @"monH": @(monH),
                @"initialCursorX": @(initCursorX),
                @"initialCursorY": @(initCursorY),
                @"windows": windowsArr,
            };

            NSError *jsonErr = nil;
            NSData *jsonData = [NSJSONSerialization dataWithJSONObject:payload options:0 error:&jsonErr];
            if (jsonData != nil && jsonErr == nil) {
                NSString *jsonStr = [[NSString alloc] initWithData:jsonData encoding:NSUTF8StringEncoding];
                if (jsonStr != nil) {
                    const char *utf8 = [jsonStr UTF8String];
                    if (utf8 != NULL) {
                        result_cstr = strdup(utf8);
                    }
                }
            }
        }
    });

    return result_cstr;
}

/// 将 macOS 截屏覆盖层窗口提升至菜单栏与程序坞之上，并立即激活前景焦点以保证 1:1 跟随与 Esc 响应。
void vk_mac_elevate_snipper_window(void *ns_window_ptr) {
    if (ns_window_ptr == NULL) return;
    vk_run_on_main_sync(^{
        @autoreleasepool {
            NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
            if (!win) return;
            [win setLevel:NSScreenSaverWindowLevel];
            [win setCollectionBehavior:(NSWindowCollectionBehaviorCanJoinAllSpaces |
                                        NSWindowCollectionBehaviorFullScreenAuxiliary |
                                        NSWindowCollectionBehaviorStationary)];
            [win makeKeyAndOrderFront:nil];
#if defined(__MAC_14_0) && __MAC_OS_X_VERSION_MAX_ALLOWED >= __MAC_14_0
            [NSApp activate];
#else
            [NSApp activateIgnoringOtherApps:YES];
#endif
        }
    });
}

/// 将 macOS 独立悬浮窗配置为跨桌面（All Spaces）且可悬浮于全屏应用之上的浮动层级。
void vk_mac_configure_overlay_window(void *ns_window_ptr) {
    if (ns_window_ptr == NULL) return;
    vk_run_on_main_sync(^{
        @autoreleasepool {
            NSWindow *win = (__bridge NSWindow *)ns_window_ptr;
            if (!win) return;
            [win setLevel:NSFloatingWindowLevel];
            [win setCollectionBehavior:(NSWindowCollectionBehaviorCanJoinAllSpaces |
                                        NSWindowCollectionBehaviorFullScreenAuxiliary |
                                        NSWindowCollectionBehaviorIgnoresCycle)];
        }
    });
}
