import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AppEvent, LocaApi } from '../shared/types'

const call =
  (name: string) =>
  (...args: unknown[]): Promise<any> =>
    ipcRenderer.invoke(`loca:${name}`, ...args)

const api: LocaApi = {
  boot: call('boot'),
  onEvent(cb) {
    const on = (_: unknown, e: AppEvent): void => cb(e)
    ipcRenderer.on('loca:event', on)
    return () => void ipcRenderer.removeListener('loca:event', on)
  },
  transcript: call('transcript'),
  createAgent: call('createAgent'),
  updateAgent: call('updateAgent'),
  removeAgent: call('removeAgent'),
  clearChat: call('clearChat'),
  send: call('send'),
  unqueue: call('unqueue'),
  stop: call('stop'),
  stopTeam: call('stopTeam'),
  answer: call('answer'),
  setVisible: call('setVisible'),
  pickFolder: call('pickFolder'),
  openFolder: call('openFolder'),
  openExternal: call('openExternal'),
  saveImage: call('saveImage'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  refreshProviders: call('refreshProviders'),
  installProvider: call('installProvider'),
  connectProvider: call('connectProvider'),
  updateSettings: call('updateSettings'),
  checkForUpdate: call('checkForUpdate'),
  installUpdate: call('installUpdate')
}

contextBridge.exposeInMainWorld('loca', api)
