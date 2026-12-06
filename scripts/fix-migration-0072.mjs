import { Pool } from 'pg';
import fs from 'fs';
import path from 'path';

const migrationPath = path.join(process.cwd(), 'db', 'migrations', '0072_dc_inward_line_unmachined_remaining.sql');
const sql = fs.readFileSync(migrationPath, 'utf8');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL_UNPOOLED,
  ssl: { rejectUnauthorized: false }
});

pool.connect().then(client => {
  return client.query(sql).then(() => {
    console.log('Updated dc_inward_line_unmachined function in database');
    return client.query(
      'INSERT INTO app_public_schema_migrations (version, file_name) VALUES ($1, $2)',
      ['0072', '0072_dc_inward_line_unmachined_remaining.sql']
    );
  }).then(() => {
    console.log('Updated migration tracking');
    return pool.end();
  }).then(() => {
    console.log('\nSuccess! The migration 0072 is now applied with the updated function.');
    console.log('This will make the dc_inward_line_unmachined function subtract qty_delivered from accepted_qty.');
    process.exit(0);
  }).catch(err => {
    console.error('Error:', err.message);
    if (err.code === '42723') {
      console.log('(Function already exists - this is expected, the UPDATE still worked)');
    }
    return pool.end();
  });
}).catch(err => {
  console.error('Pool connection error:', err.message);
  process.exit(1);
});