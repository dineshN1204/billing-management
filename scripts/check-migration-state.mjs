#!/usr/bin/env node
/**
 * Read-only diagnostic: what migration state does a database actually have?
 *
 * Compares the app (production) and test branches against the migrations that
 * exist on disk, and checks for the schema/function markers of the outward-DC
 * lifecycle:
 *
 *   - dc_items.qty_delivered            (0025: per-line delivery)
 *   - record_dispatch without ALREADY_DELIVERED guard (0042: re-dispatch)
 *   - confirm_delivery with unmachined check          (0070: machining-complete gate)
 *   - dc_items.qty_billed + bill_dc_line_links        (0071: multi-bill per DC)
 *
 * It never prints connection strings or other secrets; it prints only the
 * summary below. No writes are performed.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const here = dirname(fileURLToPath(import.meta.url))
const migrationDir = join(here, '..', 'db', 'migrations')

function readEnvFile(file) {
  try {
    const values = {}
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
      if (!match) continue
      values[match[1]] = match[2].trim().replace(/^"(.*)"$/, '$1')
    }
    return values
  } catch {
    return {}
  }
}

const fileEnv = readEnvFile(join(here, '..', '.env'))

const targets = [
  { label: 'app (production)', url: process.env.DATABASE_URL_UNPOOLED || fileEnv.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL || fileEnv.DATABASE_URL },
  { label: 'test branch',       url: process.env.DATABASE_URL_TEST || fileEnv.DATABASE_URL_TEST },
]

const diskMigrations = (await import('node:fs')).readdirSync(migrationDir)
  .filter(name => name.endsWith('.sql'))
  .sort()
  .map(name => name.replace(/\.sql$/, ''))

async function probe(label, url) {
  console.log(`\n=== ${label} ===`)
  if (!url) { console.log('  (no connection string available)'); return }

  const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } })
  try {
    await client.connect()

    // 1. Recorded migrations
    const mig = await client.query(
      `select to_regclass('public.app_public_schema_migrations') as t`,
    )
    if (!mig.rows[0].t) {
      console.log('  migration ledger: NO app_public_schema_migrations table (bookkeeping absent)')
    } else {
      const applied = await client.query(
        `select file_name from public.app_public_schema_migrations order by file_name`,
      )
      const names = applied.rows.map(r => r.file_name.replace(/\.sql$/, ''))
      console.log(`  migration ledger: ${names.length} recorded`)
      const missing = diskMigrations.filter(m => !names.includes(m))
      console.log(`  on disk but NOT recorded (${missing.length}): ${missing.slice(0, 40).join(', ') || '(none)'}`)
      const extra = names.filter(n => !diskMigrations.includes(n))
      if (extra.length) console.log(`  recorded but NOT on disk: ${extra.join(', ')}`)
    }

    // 2. Schema markers
    const cols = await client.query(
      `select column_name from information_schema.columns
       where table_schema = 'public' and table_name = 'dc_items'
         and column_name in ('qty_delivered','qty_billed')
       order by column_name`,
    )
    const colNames = cols.rows.map(r => r.column_name)
    console.log(`  dc_items columns: qty_delivered=${colNames.includes('qty_delivered')}, qty_billed=${colNames.includes('qty_billed')}`)

    const tables = await client.query(
      `select to_regclass('public.bill_dc_line_links') as t`,
    )
    console.log(`  bill_dc_line_links table: ${tables.rows[0].t ? 'yes' : 'no'}`)

    // 3. Function markers
    const fns = await client.query(
      `select p.proname, pg_get_functiondef(p.oid) as def
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public'
         and p.proname in ('confirm_delivery','record_dispatch','bill_dc_lines')`,
    )
    const byName = Object.fromEntries(fns.rows.map(r => [r.proname, r.def]))
    for (const name of ['confirm_delivery', 'record_dispatch', 'bill_dc_lines']) {
      const def = byName[name]
      if (!def) { console.log(`  function ${name}: MISSING`); continue }
      const bits = []
      if (name === 'confirm_delivery') {
        bits.push(def.includes('unmachined') ? 'has machining-remaining gate (0070)' : 'NO machining-remaining gate (pre-0070)')
        bits.push(def.includes('partially_delivered') ? 'derives partial status (0025)' : 'status derivation missing')
      }
      if (name === 'record_dispatch') {
        bits.push(def.includes('ALREADY_DELIVERED') ? 'still refuses delivered (pre-0042)' : 're-dispatch allowed (0042)')
      }
      if (name === 'bill_dc_lines') {
        bits.push(def.includes('qty_billed') && def.includes('available') ? 'line-level billing (0071)' : 'unexpected body')
      }
      console.log(`  function ${name}: ${bits.join('; ')}`)
    }
  } catch (err) {
    console.log(`  ERROR: ${err.message}`)
  } finally {
    await client.end().catch(() => {})
  }
}

for (const t of targets) await probe(t.label, t.url)
console.log('\nDone. (read-only; nothing was written)')
