'use strict';
/* 渲染层唯一可用的能力入口。只暴露白名单，不暴露 ipcRenderer 本体。
   注意：这里没有 quit()。退出必须走 quit:request，由主进程判断是否放行。 */
const { contextBridge, ipcRenderer } = require('electron');

const SEND = ['alarms:sync', 'ring:state', 'ring:finished', 'ring:failed', 'app:log'];
const INVOKE = ['ring:snooze', 'quit:request', 'quit:submit', 'auth:set', 'auth:status',
  'autolaunch:set', 'autolaunch:status', 'runtime:info'];
const LISTEN = ['alarm:fire', 'alarm:disable', 'quit:blocked', 'request:exit'];

contextBridge.exposeInMainWorld('AlarmDesktop', {
  isElectron: true,
  send(channel, payload) {
    if (SEND.includes(channel)) ipcRenderer.send(channel, payload);
  },
  invoke(channel, payload) {
    if (!INVOKE.includes(channel)) return Promise.reject(new Error('channel not allowed: ' + channel));
    return ipcRenderer.invoke(channel, payload);
  },
  on(channel, cb) {
    if (!LISTEN.includes(channel)) return () => {};
    const h = (e, ...args) => cb(...args);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.removeListener(channel, h);
  }
});
