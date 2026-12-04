import { defineStore } from 'pinia'
import { shallowRef } from 'vue'
import { workspace } from './core/state'
import { pressWorkspace } from './core/pressState'

export const useWorkspace = defineStore('workspace', () => {
  const state = shallowRef(workspace.state())
  workspace.subscribe(() => { state.value = workspace.state() })
  return { state }
})

export const usePress = defineStore('press', () => {
  const state = shallowRef(pressWorkspace.state())
  pressWorkspace.subscribe(() => { state.value = pressWorkspace.state() })
  return { state }
})

export { workspace }
export { pressWorkspace }
