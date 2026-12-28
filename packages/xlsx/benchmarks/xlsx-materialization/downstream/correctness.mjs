// T1/T2/T3 统一正确性门禁辅助（benchmark-only）。
import { Buffer } from 'node:buffer'
import * as arrow from 'apache-arrow'

function fieldTypeName(field) {
  return field.type?.toString?.() ?? String(field.type)
}

export function diffArrowTables(
  reference,
  candidate,
  options = {},
) {
  const result = {
    schemaEqual: true,
    rowCountEqual: true,
    nullParity: true,
    numericParity: true,
    stringUtf8BytesParity: true,
    mixedSemantics: true,
    int64Precision: true,
    emptyStringVsNull: true,
    rowOrderPreserved: true,
    equal: true,
    columnsCompared: 0,
    rowsCompared: 0,
    typeChanges: [],
    firstMismatch: null,
  }
  const fail = (message) => {
    if (!result.firstMismatch) result.firstMismatch = message
    result.equal = false
  }
  if (reference.numRows !== candidate.numRows) {
    result.rowCountEqual = false
    fail(`rowCount ${reference.numRows} != ${candidate.numRows}`)
  }
  if (reference.numCols !== candidate.numCols) {
    result.schemaEqual = false
    fail(`numCols ${reference.numCols} != ${candidate.numCols}`)
  }
  const rows = Math.min(reference.numRows, candidate.numRows)
  const cols = Math.min(reference.numCols, candidate.numCols)
  for (let col = 0; col < cols; col += 1) {
    const refField = reference.schema.fields[col]
    const candField = candidate.schema.fields[col]
    const refType = fieldTypeName(refField)
    const candType = fieldTypeName(candField)
    if (refField.name !== candField.name) {
      result.schemaEqual = false
      fail(`column ${col} name ${refField.name} != ${candField.name}`)
    }
    if (refType !== candType) {
      const allowLarge =
        options.allowLargeUtf8 === true && refType === 'Utf8' && candType === 'LargeUtf8'
      result.typeChanges.push({ column: refField.name, reference: refType, candidate: candType, expected: allowLarge })
      if (!allowLarge) {
        result.schemaEqual = false
        fail(`column ${refField.name} type ${refType} != ${candType}`)
      }
    }
    const refVector = reference.getChildAt(col)
    const candVector = candidate.getChildAt(col)
    let refNulls = 0
    let candNulls = 0
    let refEmpty = 0
    let candEmpty = 0
    const isUtf8 = refType === 'Utf8' || refType === 'LargeUtf8'
    const isInt64 = refType === 'Int64'
    for (let row = 0; row < rows; row += 1) {
      const a = refVector.get(row)
      const b = candVector.get(row)
      const aNull = a === null || a === undefined
      const bNull = b === null || b === undefined
      if (aNull) refNulls += 1
      if (bNull) candNulls += 1
      if (aNull !== bNull) {
        result.nullParity = false
        fail(`column ${refField.name} row ${row} null parity ${aNull} != ${bNull}`)
        break
      }
      if (aNull) continue
      if (isUtf8) {
        if (a === '') refEmpty += 1
        if (b === '') candEmpty += 1
        if (a !== b) {
          const aBytes = Buffer.from(String(a), 'utf8')
          const bBytes = Buffer.from(String(b), 'utf8')
          if (Buffer.compare(aBytes, bBytes) !== 0) {
            result.stringUtf8BytesParity = false
            fail(`column ${refField.name} row ${row} UTF-8 bytes mismatch`)
            break
          }
        }
      } else if (isInt64) {
        if (typeof a !== 'bigint' || typeof b !== 'bigint' || a !== b) {
          result.int64Precision = false
          fail(`column ${refField.name} row ${row} Int64 mismatch ${String(a)} != ${String(b)}`)
          break
        }
      } else if (typeof a === 'number' || typeof b === 'number') {
        if (!Object.is(a, b)) {
          result.numericParity = false
          fail(`column ${refField.name} row ${row} numeric mismatch ${String(a)} != ${String(b)}`)
          break
        }
      } else if (a !== b) {
        result.numericParity = false
        fail(`column ${refField.name} row ${row} value mismatch ${String(a)} != ${String(b)}`)
        break
      }
    }
    if (refNulls !== candNulls) {
      result.nullParity = false
      fail(`column ${refField.name} null count ${refNulls} != ${candNulls}`)
    }
    if (isUtf8 && refEmpty !== candEmpty) {
      result.emptyStringVsNull = false
      fail(`column ${refField.name} empty string count ${refEmpty} != ${candEmpty}`)
    }
    result.columnsCompared += 1
  }
  result.rowsCompared = rows
  if (options.expectedType === 'LargeUtf8') {
    // LargeUtf8 变体预期 schema 类型与基线不同；单独标记，不把逻辑值不等价混入。
    result.typeChangesExpected =
      result.typeChanges.length > 0 && result.typeChanges.every((item) => item.expected)
  }
  return result
}

export function diffIpcStream(ipc, reference, options = {}) {
  const table = arrow.tableFromIPC(ipc)
  return { ...diffArrowTables(reference, table, options), ipcBytes: ipc.byteLength }
}

export function expectedColumnKind(type) {
  if (type === 'float64' || type === 'int64' || type === 'bool' || type === 'null') return 'primitive'
  if (type === 'utf8') return 'string'
  return 'mixed'
}
