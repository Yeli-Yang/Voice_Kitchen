import { isTauriEnvironment, type PlatformBridge } from './platform-bridge';
import { createTauriBridge } from './tauri-bridge';
import { createWebBridge } from './web-bridge';

let cachedBridge: PlatformBridge | null = null;

export function getPlatformBridge(): PlatformBridge {
  if (!cachedBridge) {
    cachedBridge = isTauriEnvironment() ? createTauriBridge() : createWebBridge();
  }
  return cachedBridge;
}
