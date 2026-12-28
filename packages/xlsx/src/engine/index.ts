/**
 * xlsx 引擎入口：definePlugin（WorkStudio 0.3 插件框架）。
 *
 * 命令面只有两组：
 *   agent   guide / read        —— `expose.agent: true`，常开
 *   page    page                —— 页面通道，`agent: false` + 租约令牌
 * 写命令（create / apply）在 P2 / P3 接入；页面通道的 op 会随之扩展。
 */

import { definePlugin } from '@work-studio/sdk'

import { apply } from './commands/apply'
import { createWorkbook } from './commands/create'
import { guide } from './commands/guide'
import { page, PAGE_OPS } from './commands/page'
import { analyze, read } from './commands/read'
import { diagnose, inspect, query } from './commands/analysis-tools'
import { hashOfFile, resetHashes } from './hash'
import { resetSessions, sessionKeys } from './sessions'
import {
  activeEngineKind,
  killActiveWorkerForTest,
  resetWasmEngine,
  wasmUnavailableDetail,
  wasmUnavailableReason,
} from './wasm'
import { resetViews } from './read'
import {
  analysisCacheStats,
  analysisRelationCacheStats,
  analyzeAggregate,
  analyzeProfile,
  analyzeQuery,
  clearAnalysisCache,
  invalidateAnalysisCache,
  killAnalysisDuckDbForTest,
  timeoutAnalysisDuckDbForTest,
  resetAnalysisService,
  resetOverrideSessions,
  setAnalysisServiceTestHooks,
  type AnalysisCommandOptions,
} from './analysis/service'
import { xlsxResource, xlsxResourcesWorker } from './resource'
import { clearScope, setScope } from './scope'
import { bindNotifier, enqueue, resetLeases } from './state'
import { assertXlsxFile } from './ref'
import { cellTarget } from '../shared/search-location'
import { CommandError } from './errors'

const REF = { type: 'string', required: true } as const

export const workstudio = definePlugin({
  events: true,
  resources: {
    xlsx: xlsxResource,
  },
  commands: {
    'xlsx.guide': {
      summary:
        '取 .xlsx 的命令词汇：无参 → 四组 op 名与数量；group → 组内 schema；op → 单条 schema 与示例。' +
        '写命令前先调它，不要凭记忆写 op。',
      args: {
        ref: REF,
        group: { enum: ['cells', 'structure', 'sheets', 'objects'] },
        op: { type: 'string' },
      },
      expose: { agent: true },
      run: (input) => guide(input as Record<string, unknown>),
    },

    'xlsx.read': {
      summary:
        '读单个工作簿的原始内容：context（概览）、sheets（工作表清单）、range（区域值，支持 ' +
        'cols（A,C:E）、maxRows（默认 500 / ≤5000 格）、where（formula/error/blank/nonEmpty/number/text/all）与 cursor 分页）、' +
        'formulas、find、audit（诊断）、layout（合并区/行高/列宽）、format（字体/填充/数字格式/对齐/边框）。' +
        '只读不写盘；结果首行带 hash/size 令牌，写命令用它做基线。' +
        '兼容保留 schema/profile/aggregate（新代码请用 xlsx.analyze）。',
      args: {
        ref: REF,
        what: {
          enum: [
            'context',
            'sheets',
            'range',
            'formulas',
            'find',
            'audit',
            'layout',
            'format',
            'schema',
            'profile',
            'aggregate',
          ],
        },
        sheet: { type: 'string' },
        range: { type: 'string' },
        start: { type: 'string' },
        end: { type: 'string' },
        query: { type: 'string' },
        regex: { type: 'boolean' },
        matchCase: { type: 'boolean' },
        limit: { type: 'number' },
        cols: { type: 'string' },
        maxRows: { type: 'number' },
        where: {
          enum: ['all', 'formula', 'error', 'blank', 'nonEmpty', 'number', 'text'],
        },
        cursor: { type: 'string' },
      },
      expose: { agent: true },
      run: (input) => read(input as Record<string, unknown>),
    },

    'xlsx.inspect': {
      summary:
        '一次获取分析所需的轻量结构模型（不扫描全表画像）：返回全部 Sheet/relation、表头行、数据区域、行列数、列 id/name/类型/角色/单位、预览质量计数（typeMismatchCount/errorCount/formulaCount）与确认项。多文件星型模型可用未声明的 sources 数组/JSON（[{ name, ref?, sheet?, range?, overrides? }]）一次合并返回；常规分析先 inspect，再生成只读 SQL 调 xlsx.query。',
      args: {
        ref: REF,
        sheet: { type: 'string' },
        range: { type: 'string' },
      },
      expose: { agent: true },
      run: (input) => inspect(input as Record<string, unknown>),
    },

    'xlsx.query': {
      summary:
        '在已解析的数据模型上执行只读 SQL（SELECT/WITH，单条；禁止 DDL/DML/ATTACH/COPY/PRAGMA/SET/多语句/文件表函数）。表名用 inspect 返回的 relation/sources[].name，列名用列 id（c0/c1…）；支持多表 JOIN 与 GROUPING SETS。返回 rows/execution/coverage 及查询级 quality（affectedWarnings 仅含当前 SQL 依赖的列，unrelatedWarnings 单列；skippedRows/coercedRows 按实际执行路径统计）。可传 queries 数组/JSON 一次执行多条并复用已注册关系；只读，结果有行数/字节上限（truncated/complete）。',
      args: {
        ref: REF,
        sql: { type: 'string' },
        limit: { type: 'number' },
      },
      expose: { agent: true },
      run: (input) => query(input as Record<string, unknown>),
    },

    'xlsx.diagnose': {
      summary:
        '按需诊断（只读）：仅定位指定列（cols，支持 A1 列选择或 c* 列 id）或当前查询 quality.affectedIssues 指向的列中的类型不匹配/错误单元格，返回 issue 列表（address、locator、value、column、row）与计数，不生成整表 profile。issue 可选 all/typeMismatch/error；limit 1..1000。',
      args: {
        ref: REF,
        sheet: { type: 'string' },
        range: { type: 'string' },
        cols: { type: 'string' },
        issue: { enum: ['all', 'typeMismatch', 'error'] },
        limit: { type: 'number' },
      },
      expose: { agent: true },
      run: (input) => diagnose(input as Record<string, unknown>),
    },

    'xlsx.analyze': {
      summary:
        '结构化分析命令（兼容/高级 spec）：what=schema（表头/汇总行/区域/列类型角色单位/置信度）、' +
        'profile（列画像/采样/错误定位）、aggregate（结构化分组聚合）。' +
        '结构化参数放在 spec（对象或 JSON 字符串，透传，不声明）：' +
        'from/sources[{name,ref?,sheet?,range?,region?,view?,overrides?}]/measures[{column,op:sum|avg|median|min|max|count|countDistinct,alias,caseWhen?}]/' +
        'groupBy[{column,bucket?,alias?}]/where/having/orderBy/pivot/limit/offset/cursor/joins/overrides；' +
        'sources[].ref 可只读引用工作区其它 xlsx/csv 文件做跨文件 JOIN 分析（不暴露任意 SQL）。' +
        '结果含 coverage/warnings/lineage，支持页面 live 快照与磁盘回退。常规快速路径优先用 xlsx.inspect → xlsx.query；仅在需要 profile/pivot/结构化 spec 或兼容旧调用时使用本命令。',
      args: {
        ref: REF,
        what: {
          enum: ['schema', 'profile', 'aggregate'],
          required: true,
        },
        sheet: { type: 'string' },
        range: { type: 'string' },
        cols: { type: 'string' },
        cursor: { type: 'string' },
      },
      expose: { agent: true },
      run: (input) => analyze(input as Record<string, unknown>),
    },

    'xlsx.locate': {
      summary: '在已打开的工作簿内选中查找结果（不重载页面）。传入查找结果中的 locator。',
      args: {
        ref: REF,
        locator: { type: 'string', required: true },
        structureEpoch: { type: 'number' },
      },
      expose: { agent: true },
      run: async (input) => {
        if (!cellTarget(String(input['locator']))) throw new CommandError('command.invalid', '无效的单元格位置')
        const file = await assertXlsxFile(String(input['ref']))
        const payload = await enqueue(file.ref, { type: 'locate', params: input })
        if (payload.error) throw new CommandError(payload.error.code, payload.error.message)
        return payload.data
      },
    },

    'xlsx.create': {
      summary:
        '从零新建 .xlsx：ref 是尚不存在的目标资源（工作区内、父目录已存在）。' +
        'sheets 是 [{ name, rows }]，rows 二维数组里以 = 开头写成公式；也支持 rows / csv 建单表。' +
        '空内容 = 空白工作簿。目标已存在时拒绝，改已有工作簿请用 xlsx.apply。',
      args: {
        ref: REF,
        // sheets / rows / csv：数组或 JSON 字符串都接受，所以不声明（同 apply）。
      },
      expose: { agent: true },
      run: (input, ctx) => createWorkbook(input as Record<string, unknown>, ctx),
    },

    'xlsx.apply': {
      summary:
        '按顺序执行一批命令（上限 200，op 见 xlsx.guide）。' +
        'cells / structure / sheets 组不需要页面；objects 组（图表/透视表/条件格式/批注/筛选等）需要打开页面，' +
        '否则整批回 command.page-unavailable。' +
        '有页面时命令进页面事务：含 A1 坐标的结构类 op 需 structureEpoch，读内容型 op（fill/copy/sort/find）需 docRev。' +
        '被拒时回执给出 index 与 code。禁止用 write/edit 改 .xlsx。',
      args: {
        ref: REF,
        baseHash: { type: 'string' },
        docRev: { type: 'number' },
        structureEpoch: { type: 'number' },
        dryRun: { type: 'boolean' },
        // `commands` 不声明：要同时接受对象数组与 JSON 字符串（宿主只校验声明项）。
      },
      expose: { agent: true },
      run: (input, ctx) => apply(input as Record<string, unknown>, ctx),
    },

    'xlsx.page': {
      summary:
        '页面通道（内部）：status/open/chunk/meta/range/formulas/recalc/filterRows/redactions '+
        '等只读 op；unlock 用密码解密加密工作簿（只存引擎内存，不写盘）；' +
        'exportCsv 导出当前表（写盘，不写工作簿）；' +
        'attach 发放令牌；report/detach 需令牌。助手不要调用。',
      args: {
        ref: REF,
        pageId: { type: 'string' },
        token: { type: 'string' },
        // 枚举必须与 commands/page.ts 接受的 op 一致：宿主进引擎前按这里校验，
        // 漏一个就是「参数非法：op」（unlock 曾因此让加密工作簿打不开）。
        op: { enum: [...PAGE_OPS] },
        // `input` 故意不声明：宿主对声明过的参数做 `typeof` 严格校验，
        // 而这里要传对象甚至 Uint8Array（save/chunk）。未声明的字段原样透传。
      },
      expose: { agent: false },
      run: (input, ctx) => page(input as Record<string, unknown>, ctx),
    },
  },
  lifecycle: {
    activate(scope) {
      setScope(scope)
      // agent → 页面 的请求只推 id/type；正文由页面用 `pending` 取。
      bindNotifier((ref, request) => {
        // 广播给所有订阅 xlsx/events 的页面；页面按 pageId 认领自己的请求。
        scope.events.emit('request', {
          id: request.id,
          type: request.type,
          ref: request.ref ?? ref,
          pageId: request.pageId,
        })
      })
    },
    deactivate() {
      xlsxResourcesWorker.close()
      resetLeases()
      resetViews()
      void resetAnalysisService()
      resetHashes()
      resetWasmEngine()
      resetSessions()
      clearScope()
    },
  },
})

/**
 * 测试/诊断钩子：不进入 `commands.json`，只供测试验证引擎生命周期/会话缓存
 * （例如模拟 worker 崩溃后旧 session 缓存是否会被清掉）。
 */
export const __xlsxTest = {
  killActiveWorker: killActiveWorkerForTest,
  resetEngine: resetWasmEngine,
  resetSessions,
  sessionKeys,
  wasmUnavailableReason,
  wasmUnavailableDetail,
  activeEngineKind,
  resetAnalysis: resetAnalysisService,
  resetOverrides: resetOverrideSessions,
  cacheStats: analysisCacheStats,
  relationCacheStats: analysisRelationCacheStats,
  /** P3 测试注入：默认 null；仅用于确定性生命周期/缓存淘汰验证，不改变默认行为。 */
  setAnalysisTestHooks: setAnalysisServiceTestHooks,
  /** C2-B PoC 测试入口：显式传 AnalysisCommandOptions（relationStorageMode 等），不改命令默认行为。 */
  analysisWithOptions: async (
    ref: string,
    what: 'profile' | 'aggregate' | 'query',
    input: Record<string, unknown>,
    options: AnalysisCommandOptions = {},
  ) => {
    const file = await assertXlsxFile(ref)
    const hash = await hashOfFile(file)
    if (what === 'profile') return analyzeProfile(file, hash, input, options)
    if (what === 'aggregate') return analyzeAggregate(file, hash, input, options)
    return analyzeQuery(file, hash, input, options)
  },
  clearAnalysisCache,
  invalidateAnalysisCache,
  killAnalysisDuckDb: killAnalysisDuckDbForTest,
  timeoutAnalysisDuckDb: timeoutAnalysisDuckDbForTest,
}

export default workstudio
