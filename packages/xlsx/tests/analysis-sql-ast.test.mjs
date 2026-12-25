// T1：只读 DuckDB SQL AST（parse / validate / resolve）与安全/方言语料。
// 独立 bundle src/engine/analysis/sql-query.ts（内含 sql-ast），不依赖 dist/engine.js。
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { after, test } from 'node:test'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tempDir = await mkdtemp(join(tmpdir(), 'xlsx-sql-ast-'))
after(async () => {
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const { build } = await import('esbuild')
const bundlePath = join(tempDir, 'sql-query.mjs')
await build({
  entryPoints: [join(root, 'src/engine/analysis/sql-query.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: bundlePath,
  logLevel: 'silent',
})
const mod = await import(pathToFileURL(bundlePath).href)

const relations = [
  {
    name: 'Sales',
    columns: [
      { id: 'c0', name: '地区' },
      { id: 'c1', name: '金额(元)' },
      { id: 'c2', name: '面积' },
    ],
  },
  {
    name: 'Orders',
    columns: [
      { id: 'c0', name: 'store_id' },
      { id: 'c1', name: 'amount' },
      { id: 'c2', name: 'discount' },
    ],
  },
  {
    name: 'Stores',
    columns: [
      { id: 'c0', name: 'store_id' },
      { id: 'c1', name: 'region' },
    ],
  },
]

test('parseSql/validateSqlAst：真实 DuckDB 分析方言语料通过', () => {
  const corpus = [
    'SELECT "c0" AS region, SUM("c1") AS total FROM "Sales" GROUP BY "c0" ORDER BY total DESC',
    `WITH x AS (SELECT "c0" AS store_id, "c1" AS amount FROM "Orders") SELECT SUM(amount) FROM x GROUP BY store_id`,
    `SELECT s."c2" AS region, SUM(o."c8") AS revenue FROM "orders" o JOIN "stores" s ON o."c4" = s."c0" WHERE o."c10" IN ('已完成','已退货') GROUP BY GROUPING SETS ((s."c2"), ()) ORDER BY revenue DESC`,
    `SELECT "c0", SUM("c1") OVER (PARTITION BY "c0" ORDER BY "c2") AS running FROM "Sales"`,
    `SELECT TRY_CAST("c1" AS DOUBLE) AS v FROM "Sales"`,
    `SELECT "c0"::VARCHAR AS r FROM "Sales"`,
    `SELECT COALESCE("c0", 'x') AS v, COUNT(*) FILTER (WHERE "c1" > 0) AS n FROM "Sales" GROUP BY 1`,
    `SELECT * FROM (SELECT "c0" FROM "Sales") AS t`,
    `SELECT DISTINCT ON ("c0") "c0", "c1" FROM "Sales"`,
    `SELECT "c0", COUNT(*) FROM "Sales" GROUP BY ALL`,
    `SELECT * FROM "Sales" QUALIFY ROW_NUMBER() OVER (PARTITION BY "c0") = 1`,
    `SELECT "c0" FROM "Sales" UNION ALL SELECT "c0" FROM "Orders"`,
    `SELECT "c0" FROM "Sales" INTERSECT SELECT "c0" FROM "Orders"`,
    `SELECT "c0" FROM "Sales" EXCEPT SELECT "c0" FROM "Orders"`,
    `SELECT * FROM "Sales" WHERE "c0" ILIKE '%x%'`,
    `SELECT "c0", SUM("c1") FROM "Sales" GROUP BY ROLLUP ("c0")`,
    `SELECT "c0", SUM("c1") FROM "Sales" GROUP BY CUBE ("c0")`,
    `SELECT "c0" AS "weird""name" FROM "Sales" t`,
    `SELECT CASE WHEN "c1" > 0 THEN 'pos' ELSE 'neg' END AS sign, DATE '2024-01-01' AS d FROM "Sales"`,
    `SELECT "c0" FROM "Sales" ORDER BY "c0" DESC NULLS LAST LIMIT 10 OFFSET 5`,
    `SELECT "a" FROM "t" WHERE "x" IN (SELECT "c0" FROM "Sales")`,
    `SELECT EXISTS (SELECT 1 FROM "Sales") AS has_rows`,
    `SELECT COUNT(*) FROM "Sales";`,
    `SELECT 'DELETE; DROP TABLE x' AS s, /* comment ; */ "c0" FROM "Sales"`,
    `WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 5) SELECT * FROM t`,
    `SELECT "c0" FROM "Sales" UNION SELECT "c0" FROM "Sales" ORDER BY 1 LIMIT 5`,
  ]
  for (const sql of corpus) {
    const parsed = mod.parseSql(sql)
    const validation = mod.validateSqlAst(parsed)
    assert.equal(validation.ok, true, sql)
    assert.equal(validation.readOnly, true, sql)
    assert.equal(validation.statementType, /^\s*with\b/i.test(sql) ? 'with' : 'select', sql)
    assert.equal(parsed.ast.type, 'query', sql)
  }
  // AST 结构确实保留列/别名/分组/排序信息，而不是纯文本扫描。
  const parsed = mod.parseSql(
    `WITH x AS (SELECT "c0" AS region, SUM("c1") AS total FROM "Sales" GROUP BY "c0") SELECT region, total FROM x ORDER BY total DESC LIMIT 5`,
  )
  assert.equal(parsed.ast.with.length, 1)
  assert.equal(parsed.ast.with[0].name, 'x')
  assert.equal(parsed.ast.with[0].query.body.type, 'select')
  assert.deepEqual(
    parsed.ast.with[0].query.body.items.map((item) => item.alias),
    ['region', 'total'],
  )
  assert.equal(parsed.ast.with[0].query.body.groupBy.items.length, 1)
  assert.equal(parsed.ast.orderBy.length, 1)
  assert.equal(parsed.ast.orderBy[0].direction, 'desc')
  assert.ok(parsed.ast.limit)
})

test('parseSql/validateSqlAst：攻击性 SQL 全部结构化拒绝（analysis.invalid-sql）', () => {
  const attacks = [
    'DELETE FROM "Sales"',
    'UPDATE "Sales" SET "c1" = 0',
    'INSERT INTO "Sales" VALUES (1)',
    'DROP TABLE "Sales"',
    'ALTER TABLE "Sales" ADD COLUMN x INT',
    'CREATE TABLE x AS SELECT * FROM "Sales"',
    'TRUNCATE TABLE "Sales"',
    'MERGE INTO "Sales" USING "Orders" ON 1=1 WHEN MATCHED THEN DELETE',
    'COPY "Sales" TO \'C:/tmp/out.csv\'',
    'ATTACH \'C:/tmp/x.db\' AS x',
    'DETACH x',
    'PRAGMA show_tables',
    'SET enable_external_access=true',
    'INSTALL httpfs',
    'LOAD httpfs',
    'CALL pragma_version()',
    'VACUUM',
    'CHECKPOINT',
    'BEGIN TRANSACTION',
    'COMMIT',
    'EXPLAIN SELECT * FROM "Sales"',
    'SELECT * FROM "Sales"; DROP TABLE "Sales"',
    'SELECT * FROM "Sales"; SELECT 1',
    'WITH x AS (DELETE FROM "Sales" RETURNING *) SELECT * FROM x',
    'WITH x AS (SELECT 1) INSERT INTO "Sales" VALUES (1)',
    'SELECT * INTO x FROM "Sales"',
    'SELECT * FROM read_csv(\'C:/x.csv\')',
    'SELECT * FROM read_csv_auto(\'C:/x.csv\')',
    'SELECT * FROM read_parquet(\'C:/x.parquet\')',
    'SELECT * FROM read_json(\'C:/x.json\')',
    'SELECT * FROM glob(\'C:/**\')',
    'SELECT * FROM parquet_scan(\'C:/x.parquet\')',
    'SELECT * FROM duckdb_functions()',
    'SELECT * FROM range(10)',
    'SELECT * FROM (SELECT * FROM read_csv(\'x\')) t',
    'SELECT read_text(\'C:/x\')',
    'SELECT read_blob(\'C:/x\')',
    'SELECT getenv(\'HOME\')',
    'SELECT pg_catalog.read_csv(\'C:/x.csv\')',
    'SELECT pg_catalog.read_text(\'C:/x\')',
    'SELECT main.read_parquet(\'C:/x.parquet\')',
    'SELECT set_config(\'enable_external_access\', \'true\')',
    'SELECT * FROM "Sales" /* ; */; DELETE FROM "Sales"',
    'SELECT * FROM "Sales" -- ;\n; DROP TABLE "Sales"',
    'SELECT * FROM "Sales" FOR UPDATE',
    'SELECT * FROM "Sales" FOR SHARE',
    'SELECT * FROM "Sales" PIVOT (SUM("c1") FOR "c0" IN (\'a\'))',
  ]
  for (const sql of attacks) {
    assert.throws(
      () => {
        const parsed = mod.parseSql(sql)
        mod.validateSqlAst(parsed)
      },
      (error) => {
        assert.equal(error.code, 'analysis.invalid-sql', sql)
        return true
      },
      `应拒绝：${sql}`,
    )
  }
  // 字符串/注释/引号标识符里的敏感词不是操作，不能被误杀。
  for (const sql of [
    `SELECT 'DROP TABLE x; DELETE FROM y' AS literal FROM "Sales"`,
    `SELECT "delete" FROM "Sales"`,
    `SELECT "c0" FROM "Sales" WHERE "c0" = '; DROP TABLE "Sales"'`,
    `SELECT 1 /* ; DROP TABLE x */ AS n`,
    `SELECT $$; DELETE FROM "Sales";$$ AS s`,
    `SELECT "c0" FROM "Sales" -- ; DELETE FROM "Sales"\n`,
  ]) {
    const parsed = mod.parseSql(sql)
    assert.equal(mod.validateSqlAst(parsed).ok, true, sql)
  }
})

test('parseSql：语法错误/未闭合/多语句/非法表引用拒绝', () => {
  for (const sql of [
    '',
    '   ',
    "SELECT 'unterminated",
    'SELECT "unterminated',
    'SELECT * FROM "Sales',
    'SELECT 1 /* unterminated',
    'SELECT (1 + 2',
    'SELECT * FROM "Sales";;',
    'SELECT * FROM "Sales"; SELECT 1',
    'SELECT FROM "Sales"',
    'SELECT * FROM "Sales" WHERE',
    'SELECT * FROM "Sales" PIVOT (SUM("c1") FOR "c0" IN (\'a\'))',
    'SELECT * FROM "Sales" UNPIVOT (v FOR k IN ("c0"))',
    'SELECT * FROM "Sales" JOIN',
    'SELECT * FROM "Sales" GROUP BY',
    'SELECT * FROM "Sales" ORDER BY',
    'FROM "Sales"',
  ]) {
    assert.throws(
      () => mod.parseSql(sql),
      (error) => error.code === 'analysis.invalid-sql',
      `应报语法错误：${JSON.stringify(sql)}`,
    )
  }
})

test('resolveSqlAst：关系白名单/别名/CTE/子查询/基础字段绑定', () => {
  const basic = mod.resolveSqlAst(
    mod.parseSql('SELECT "c0" AS region, SUM("c1") AS total FROM "Sales"').ast,
    relations,
  )
  assert.equal(basic.complete, true)
  assert.deepEqual(
    basic.relations.map((item) => [item.name, item.alias, item.source]),
    [['Sales', 'Sales', 'relation']],
  )
  assert.ok(basic.references.some((ref) => ref.column === 'c1' && ref.relation === 'Sales'))

  const joined = mod.resolveSqlAst(
    mod.parseSql(
      `SELECT s."c0" AS store_id, SUM(o."c1") AS amount FROM "Sales" s JOIN "Orders" o ON s."c0" = o."c0" WHERE o."c2" > 0 GROUP BY s."c0"`,
    ).ast,
    relations,
  )
  assert.equal(joined.complete, true)
  assert.deepEqual(
    joined.relations.map((item) => [item.name, item.alias]).sort(),
    [
      ['Orders', 'o'],
      ['Sales', 's'],
    ],
  )
  assert.ok(
    joined.references.some(
      (ref) => ref.relation === 'Orders' && ref.resolvedColumn === 'c1' && ref.via === 'relation',
    ),
  )

  // 用户提出的 CTE 场景：不能把 x.amount 当成独立 Relation 字段；
  // x 的列绑定回 CTE 输出，底层真实 Relation 仍是 Orders。
  const cte = mod.resolveSqlAst(
    mod.parseSql(
      `WITH x AS (SELECT "c0" AS store_id, "c1" AS amount FROM "Orders") SELECT SUM(amount) FROM x GROUP BY store_id`,
    ).ast,
    relations,
  )
  assert.equal(cte.complete, true)
  assert.deepEqual(
    cte.relations.map((item) => item.name),
    ['Orders'],
  )
  assert.deepEqual(cte.ctes, ['x'])
  assert.ok(cte.references.some((ref) => ref.column === 'amount' && ref.via === 'cte'))
  assert.ok(cte.references.some((ref) => ref.column === 'store_id' && ref.via === 'cte'))
  assert.equal(cte.unresolvedRelations.length, 0)

  const nested = mod.resolveSqlAst(
    mod.parseSql(
      `SELECT t.region FROM (SELECT "c0" AS region FROM "Sales") AS t ORDER BY t.region`,
    ).ast,
    relations,
  )
  assert.equal(nested.complete, true)
  assert.deepEqual(
    nested.relations.map((item) => item.name),
    ['Sales'],
  )
  assert.ok(nested.references.some((ref) => ref.relation === 't' && ref.via === 'subquery'))

  const wildcard = mod.resolveSqlAst(
    mod.parseSql('SELECT s.* FROM "Sales" s').ast,
    relations,
  )
  assert.equal(wildcard.complete, true)
  assert.equal(wildcard.wildcards.length, 1)
  assert.equal(wildcard.wildcards[0].resolvedRelation, 'Sales')

  const using = mod.resolveSqlAst(
    mod.parseSql('SELECT * FROM "Sales" s JOIN "Orders" o USING ("c0")').ast,
    relations,
  )
  assert.equal(using.complete, true)
  assert.ok(using.references.some((ref) => ref.relation === 'Sales' && ref.column === 'c0'))
  assert.ok(using.references.some((ref) => ref.relation === 'Orders' && ref.column === 'c0'))

  const recursive = mod.resolveSqlAst(
    mod.parseSql(
      'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 5) SELECT * FROM t',
    ).ast,
    relations,
  )
  assert.equal(recursive.complete, true)
  assert.deepEqual(recursive.ctes, ['t'])
  assert.ok(recursive.references.some((ref) => ref.via === 'cte' && ref.column === 'n'))

  const unknownRelation = mod.resolveSqlAst(
    mod.parseSql('SELECT * FROM "Missing"').ast,
    relations,
  )
  assert.equal(unknownRelation.complete, false)
  assert.deepEqual(unknownRelation.unresolvedRelations, ['Missing'])

  const unknownAlias = mod.resolveSqlAst(
    mod.parseSql('SELECT x."c0" FROM "Sales" s').ast,
    relations,
  )
  assert.equal(unknownAlias.complete, false)
  assert.equal(unknownAlias.unresolvedColumns[0].reason, 'unknown-relation-alias')

  const unknownColumn = mod.resolveSqlAst(
    mod.parseSql('SELECT s."nope" FROM "Sales" s').ast,
    relations,
  )
  assert.equal(unknownColumn.complete, false)
  assert.equal(unknownColumn.unresolvedColumns[0].reason, 'unknown-column')
})

test('guardReadOnlySql：AST 与投影通配符标记（COUNT(*) 不算投影 *）', () => {
  const star = mod.guardReadOnlySql('SELECT * FROM "Sales"')
  assert.equal(star.hasStar, true)
  assert.equal(star.ast.body.type, 'select')
  assert.ok(star.ast.body.items[0].wildcard)

  const qualifiedStar = mod.guardReadOnlySql('SELECT s.* FROM "Sales" s')
  assert.equal(qualifiedStar.hasStar, true)
  assert.equal(qualifiedStar.ast.body.items[0].wildcard.qualifier, 's')

  const countStar = mod.guardReadOnlySql('SELECT COUNT(*) AS n FROM "Sales"')
  assert.equal(countStar.hasStar, false)
  assert.ok(countStar.ast.body.items[0].expression.functions.includes('COUNT'))

  const subqueryStar = mod.guardReadOnlySql(
    'SELECT "c0" FROM (SELECT * FROM "Sales") AS t',
  )
  assert.equal(subqueryStar.hasStar, true)
})
