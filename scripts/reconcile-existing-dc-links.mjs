#!/usr/bin/env node
/**
 * Reconcile document-level bill<->challan links into line-level billing.
 *
 * Before 0073, linking a bill to a challan (`dc_link_bills`) recorded only the
 * document-level row in `bill_dc_links`; no `bill_dc_line_links` rows were
 * created, so `dc_items.qty_billed` stayed 0 and the bill form reported "0
 * already billed" even for challans that had linked bills with quantities.
 *
 * This script replays each existing link through
 * `app_private.reconcile_bill_dc_line_links`, which maps `bill_items` to
 * `dc_items` positionally and inserts the line-level rows. Anything it cannot
 * map cleanly (cardinality mismatch, a bill-line quantity exceeding the
 * challan-line dispatch, unit disagreement) raises `AMBIGUOUS_LINE_MAPPING`
 * and is reported for manual review — never guessed.
 *
 * Usage:
 *   node scripts/reconcile-existing-dc-links.mjs            # dry-run (default)
 *   node scripts/reconcile-existing-dc-links.mjs --apply    # write the results
 *
 * The target database is DATABASE_URL_TEST (falling back to
 * DATABASE_URL_UNPOOLED). It refuses production-looking hosts unless
 * --allow-production is passed, mirroring apply-migrations.mjs.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const here = dirname(fileURLToPath(import.meta.url))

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
const apply = process.argv.includes('--apply')
const url = process.env.DATABASE_URL_TEST || fileEnv.DATABASE_URL_TEST
  || process.env.DATABASE_URL_UNPOOLED || fileEnv.DATABASE_URL_UNPOOLED

if (!url) {
  console.error('No target database. Set DATABASE_URL_TEST to the test branch connection string.')
  process.exit(1)
}

const host = new URL(url).hostname
if (!apply && !process.argv.includes('--allow-production') && /production/i.test(host)) {
  console.error(`Refusing to run against ${host}: it looks like a production endpoint.`)
  console.error('Set DATABASE_URL_TEST to a test branch, or pass --allow-production deliberately.')
  process.exit(1)
}

const client = new pg.Client({ connectionString: url })

async function main() {
  await client.connect()

  const { rows: links } = await client.query(`
    select l.organization_id, l.bill_id, l.dc_id,
           b.bill_number, d.dc_number
    from public.bill_dc_links l
    join public.bills b on b.organization_id = l.organization_id and b.id = l.bill_id
    join public.dc_documents d on d.organization_id = l.organization_id and d.id = l.dc_id
    order by d.dc_number, b.bill_number
  `)

  const reconciled = []
  const flagged = []
  const skipped = []

  for (const link of links) {
    // Dry-run: wrap each link in a transaction and roll back so nothing is
    // written, but the result is real.
    await client.query('begin')
    try {
      const { rows } = await client.query(
        `select app_private.reconcile_bill_dc_line_links($1, $2, $3) as result`,
        [link.organization_id, link.bill_id, link.dc_id],
      )
      const result = rows[0].result
      if (apply) {
        await client.query('commit')
      } else {
        await client.query('rollback')
      }
      reconciled.push({ ...link, ...result })
    } catch (err) {
      await client.query('rollback')
      const detail = (err.detail || err.message || '').trim()
      flagged.push({ dc: link.dc_number, bill: link.bill_number, reason: detail })
    }
  }

  const print = (title, items) => {
    console.log(`\n=== ${title} (${items.length}) ===`)
    for (const it of items) {
      if (it.links) {
        console.log(`  ${it.dc}  <-  ${it.bill}   matched ${it.matched} line(s)`)
      } else {
        console.log(`  ${it.dc}  <-  ${it.bill}   queued but skipped`)
      }
    }
  }

  print('RECONCILED', reconciled)
  print('FLAGGED FOR REVIEW', flagged)

  console.log(`\nSummary: ${reconciled.length} reconciled, ${flagged.length} flagged, ${skipped.length} skipped`)
  console.log(apply ? 'APPLIED (writes committed).' : 'DRY-RUN (no writes; re-run with --apply to persist).')
}

main()
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
  .finally(() => client.end())
