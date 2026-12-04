export type {AndroidScreen,NativeStatus} from '../../web/src/native';
export const isAndroid=false;
const unavailable=async()=>{throw new Error('Fingerprint sign-in belongs to the Android app.');};
export const native={status:async()=>({available:false,enabled:false,active:false}),signIn:unavailable,request:unavailable,unlock:unavailable,enableBiometric:unavailable,disableBiometric:unavailable,lock:unavailable,signedOutScreenReady:async()=>{},addListener:async()=>({remove:async()=>{}})};
export const nativeNavigation={restore:async()=>({}),save:async()=>{},clear:async()=>{}};
export const nativeUnlock=unavailable;
