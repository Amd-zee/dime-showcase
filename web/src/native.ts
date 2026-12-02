import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { Session } from './api';

export const isAndroid = Capacitor.getPlatform() === 'android';
export interface NativeStatus { available: boolean; enabled: boolean; active: boolean }
interface NativeResponse { status: number; data: unknown }
interface DimeNativePlugin {
  status(): Promise<NativeStatus>;
  signIn(options: { username: string; password: string; code?: string }): Promise<NativeResponse>;
  request(options: { path: string; method: string; body?: unknown; key?: string }): Promise<NativeResponse>;
  unlock(): Promise<NativeResponse>;
  enableBiometric(): Promise<{ enabled: boolean }>;
  disableBiometric(): Promise<{ enabled: boolean }>;
  lock(): Promise<void>;
  signedOutScreenReady(): Promise<void>;
  addListener(event: 'locked', listener: () => void): Promise<PluginListenerHandle>;
}
export const native = registerPlugin<DimeNativePlugin>('DimeNative');
export interface AndroidScreen {
  view: 'overview' | 'statements' | 'account';
  month: string;
  dialog: string; // Empty, "report", or the ID of an existing entry.
}
export const nativeNavigation = registerPlugin<{
  restore(options: { sessionId: string }): Promise<Partial<AndroidScreen>>;
  save(options: AndroidScreen & { sessionId: string }): Promise<void>;
  clear(): Promise<void>;
}>('DimeNavigation');
export async function nativeUnlock(): Promise<Session> {
  const response = await native.unlock();
  if (response.status !== 200) throw new Error('Sign in with your password to continue.');
  return response.data as Session;
}
