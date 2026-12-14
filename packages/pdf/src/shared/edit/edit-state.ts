// ─── PDF 编辑状态：标注 + 表单值 + 撤销/重做（纯 reducer） ──────────
//
// 页面用 useReducer 挂这一份状态；测试直接跑 reducer。
// 撤销栈存整份标注数组快照：单文档量级（几百条）下足够，逻辑简单可靠。

import type { FormFieldInfo } from './form-detect'
import {
  remapEditPages,
  type EditPatch,
  type EditStyle,
  type PdfEdit,
  type Rect,
} from './annotations'

export type FormFieldType = 'text' | 'checkbox' | 'radio' | 'choice'

export interface FormValue {
  field: string
  type: FormFieldType
  /** text/choice: 字符串（choice 多选用 \n 连接）；checkbox/radio: 布尔。 */
  value: string | boolean
}

export interface EditState {
  edits: PdfEdit[]
  past: PdfEdit[][]
  future: PdfEdit[][]
  form: Record<string, FormValue>
  /** 标注作者名（保存时保留在评论导出里，不写进 PDF 元数据）。 */
  author: string
}

export type EditAction =
  | { type: 'add'; edit: PdfEdit }
  | { type: 'addMany'; edits: readonly PdfEdit[] }
  | { type: 'replace'; edit: PdfEdit }
  | { type: 'update'; id: string; patch: EditPatch }
  | { type: 'remove'; id: string }
  | { type: 'clear'; page?: number }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'form'; value: FormValue }
  | { type: 'formInit'; form: Record<string, FormValue> }
  | { type: 'formPrune'; fields: readonly string[] }
  | { type: 'clearForm' }
  | { type: 'remap'; mapping: Record<number, number | null | undefined> }
  | { type: 'author'; author: string }
  | { type: 'reset' }

export const MAX_HISTORY = 100

export function createEditState(author = 'WorkStudio'): EditState {
  return { edits: [], past: [], future: [], form: {}, author }
}

function withHistory(state: EditState, edits: PdfEdit[]): EditState {
  if (edits === state.edits) return state
  const past = [...state.past, state.edits].slice(-MAX_HISTORY)
  return { ...state, edits, past, future: [] }
}

/** 只处理单矩形标注：markup/ink/measure 的缩放由页面算好再整条替换。 */
interface MutableEdit {
  rect?: Rect
  text?: string
  note?: string
  field?: string
  scale?: number
  unit?: string
}

function mergePatch(edit: PdfEdit, patch: EditPatch): PdfEdit {
  const style: EditStyle = patch.style ? { ...edit.style, ...patch.style } : edit.style
  const next = { ...edit, style } as PdfEdit & MutableEdit
  if (patch.rect && 'rect' in next) next.rect = patch.rect
  if (patch.text !== undefined && 'text' in next) next.text = patch.text
  if (patch.note !== undefined) next.note = patch.note
  if (patch.field !== undefined && 'field' in next) next.field = patch.field
  if (patch.scale !== undefined && 'scale' in next) next.scale = patch.scale
  if (patch.unit !== undefined && 'unit' in next) next.unit = patch.unit
  return next
}

export function editReducer(state: EditState, action: EditAction): EditState {
  switch (action.type) {
    case 'add': {
      if (action.edit.page < 1) return state
      return withHistory(state, [...state.edits, action.edit])
    }
    case 'addMany': {
      const edits = action.edits.filter((edit) => edit.page >= 1)
      return edits.length === 0 ? state : withHistory(state, [...state.edits, ...edits])
    }
    case 'replace': {
      let changed = false
      const edits = state.edits.map((edit) => {
        if (edit.id !== action.edit.id) return edit
        changed = true
        return action.edit
      })
      return changed ? withHistory(state, edits) : state
    }
    case 'update': {
      let changed = false
      const edits = state.edits.map((edit) => {
        if (edit.id !== action.id) return edit
        changed = true
        return mergePatch(edit, action.patch)
      })
      return changed ? withHistory(state, edits) : state
    }
    case 'remove': {
      const edits = state.edits.filter((edit) => edit.id !== action.id)
      return edits.length === state.edits.length ? state : withHistory(state, edits)
    }
    case 'clear': {
      const edits =
        action.page === undefined
          ? []
          : state.edits.filter((edit) => edit.page !== action.page)
      return edits.length === state.edits.length ? state : withHistory(state, edits)
    }
    case 'undo': {
      const previous = state.past[state.past.length - 1]
      if (!previous) return state
      return {
        ...state,
        edits: previous,
        past: state.past.slice(0, -1),
        future: [state.edits, ...state.future].slice(0, MAX_HISTORY),
      }
    }
    case 'redo': {
      const next = state.future[0]
      if (!next) return state
      return {
        ...state,
        edits: next,
        past: [...state.past, state.edits].slice(-MAX_HISTORY),
        future: state.future.slice(1),
      }
    }
    case 'form': {
      return { ...state, form: { ...state.form, [action.value.field]: action.value } }
    }
    case 'formInit': {
      // 文档里读到的默认值只补缺：用户已经改过的字段保持不动。
      const next = { ...action.form, ...state.form }
      return { ...state, form: next }
    }
    case 'formPrune': {
      const allowed = new Set(action.fields)
      const next = Object.fromEntries(
        Object.entries(state.form).filter(([field]) => allowed.has(field)),
      )
      if (Object.keys(next).length === Object.keys(state.form).length) return state
      return { ...state, form: next }
    }
    case 'clearForm':
      return Object.keys(state.form).length === 0 ? state : { ...state, form: {} }
    case 'remap': {
      const edits = remapEditPages(state.edits, action.mapping)
      const same =
        edits.length === state.edits.length && edits.every((edit, i) => edit === state.edits[i])
      // 页操作本身不可撤销（已经落到工作字节里），所以清空撤销栈。
      return same
        ? state
        : { ...state, edits, past: [], future: [] }
    }
    case 'author':
      return { ...state, author: action.author }
    case 'reset':
      return createEditState(state.author)
  }
}

export function canUndo(state: EditState): boolean {
  return state.past.length > 0
}

export function canRedo(state: EditState): boolean {
  return state.future.length > 0
}

export function isDirty(state: EditState): boolean {
  return state.edits.length > 0 || Object.keys(state.form).length > 0
}

export function formValuesOf(state: EditState): FormValue[] {
  return Object.values(state.form)
}

/** 把检测到的 AcroForm 字段变成编辑态默认值。 */
export function initialFormState(fields: readonly FormFieldInfo[]): Record<string, FormValue> {
  const form: Record<string, FormValue> = {}
  for (const field of fields) {
    if (field.type === 'text') {
      form[field.name] = { field: field.name, type: 'text', value: String(field.value ?? '') }
    } else if (field.type === 'checkbox') {
      form[field.name] = { field: field.name, type: 'checkbox', value: field.value === true }
    } else if (field.type === 'radio') {
      form[field.name] = { field: field.name, type: 'radio', value: String(field.value ?? '') }
    } else if (field.type === 'dropdown' || field.type === 'optionlist') {
      const value = Array.isArray(field.value) ? field.value.join('\n') : String(field.value ?? '')
      form[field.name] = { field: field.name, type: 'choice', value }
    }
  }
  return form
}
