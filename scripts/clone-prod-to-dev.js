/**
 * Clona los datos de PRODUCCIÓN hacia la base de datos DEV (Supabase).
 *
 * - Producción: SOLO LECTURA (credenciales de `.env`).
 * - Dev: por defecto `.env.local` (Postgres local de docker-compose); otro archivo con DEV_ENV_FILE.
 * - El esquema de dev debe existir antes: levanta el backend una vez apuntando a dev
 *   (TypeORM `synchronize` crea las tablas) y luego ejecuta este script.
 * - Las contraseñas de TODOS los usuarios se reemplazan por la variable DEV_USER_PASSWORD.
 *
 * Uso (PowerShell):  $env:DEV_USER_PASSWORD="tu-clave"; node scripts/clone-prod-to-dev.js
 */
const path = require('path');
const { Client } = require('pg');
const bcrypt = require('bcryptjs');

const ROOT = path.join(__dirname, '..');
const BATCH_SIZE = 500;

function loadEnv(file) {
    const parsed = require('dotenv').config({ path: path.join(ROOT, file), processEnv: {} });
    if (parsed.error) {
        throw new Error(`No se pudo leer ${file}: ${parsed.error.message}`);
    }
    return parsed.parsed;
}

function buildClient(env, label) {
    for (const key of ['DB_HOST', 'DB_PORT', 'DB_USERNAME', 'DB_PASSWORD', 'DB_DATABASE']) {
        if (!env[key]) throw new Error(`Falta ${key} en la configuración de ${label}`);
    }
    return new Client({
        host: env.DB_HOST,
        port: Number(env.DB_PORT),
        user: env.DB_USERNAME,
        password: env.DB_PASSWORD,
        database: env.DB_DATABASE,
        ssl: ['localhost', '127.0.0.1', 'db'].includes(env.DB_HOST) ? false : { rejectUnauthorized: false },
    });
}

const quote = (identifier) => `"${identifier.replace(/"/g, '""')}"`;

async function listTables(client) {
    const res = await client.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    return res.rows.map((r) => r.table_name);
}

async function listColumns(client, table) {
    const res = await client.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1`,
        [table],
    );
    return new Set(res.rows.map((r) => r.column_name));
}

/** Ordena las tablas para insertar primero las referenciadas por llaves foráneas. */
async function sortByDependencies(client, tables) {
    const res = await client.query(
        `SELECT tc.table_name AS child, ccu.table_name AS parent
         FROM information_schema.table_constraints tc
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
         WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'`,
    );
    const set = new Set(tables);
    const deps = new Map(tables.map((t) => [t, new Set()]));
    for (const { child, parent } of res.rows) {
        if (child !== parent && set.has(child) && set.has(parent)) deps.get(child).add(parent);
    }
    const ordered = [];
    const pending = new Set(tables);
    while (pending.size > 0) {
        const ready = [...pending].filter((t) => [...deps.get(t)].every((d) => !pending.has(d)));
        if (ready.length === 0) {
            // Dependencia circular: se agregan las restantes tal cual.
            ordered.push(...pending);
            break;
        }
        ready.forEach((t) => {
            ordered.push(t);
            pending.delete(t);
        });
    }
    return ordered;
}

async function main() {
    const prodEnv = loadEnv('.env');
    const devEnv = loadEnv(process.env.DEV_ENV_FILE || '.env.local');
    devEnv.DEV_USER_PASSWORD = process.env.DEV_USER_PASSWORD;

    if (prodEnv.DB_HOST === devEnv.DB_HOST && prodEnv.DB_DATABASE === devEnv.DB_DATABASE
        && prodEnv.DB_USERNAME === devEnv.DB_USERNAME) {
        throw new Error('ABORTADO: la base dev apunta a la misma base que producción.');
    }
    const devPassword = devEnv.DEV_USER_PASSWORD;
    if (!devPassword) throw new Error('Define la variable de entorno DEV_USER_PASSWORD (contraseña de los usuarios dev)');
    const devPasswordHash = await bcrypt.hash(devPassword, 10);

    const prod = buildClient(prodEnv, 'producción');
    const dev = buildClient(devEnv, 'dev');
    await prod.connect();
    await dev.connect();

    try {
        await prod.query('SET default_transaction_read_only = on');

        const prodTables = await listTables(prod);
        const devTables = new Set(await listTables(dev));
        const tables = await sortByDependencies(dev, prodTables.filter((t) => devTables.has(t)));
        const missing = prodTables.filter((t) => !devTables.has(t));
        if (missing.length > 0) {
            console.warn(`Tablas de prod sin esquema en dev (se omiten): ${missing.join(', ')}`);
        }

        await dev.query('BEGIN');
        const allDevTruncate = [...new Set([...tables, ...[...devTables].filter((t) => !tables.includes(t))])];
        await dev.query(`TRUNCATE ${[...allDevTruncate].reverse().map(quote).join(', ')} RESTART IDENTITY CASCADE`);

        for (const table of tables) {
            const devCols = await listColumns(dev, table);
            const rows = (await prod.query(`SELECT * FROM ${quote(table)}`)).rows;
            if (table === 'users') {
                rows.forEach((row) => {
                    row.password = devPasswordHash;
                });
            }
            if (rows.length > 0) {
                const insertCols = Object.keys(rows[0]).filter((col) => devCols.has(col));
                const colList = insertCols.map(quote).join(', ');
                for (let i = 0; i < rows.length; i += BATCH_SIZE) {
                    const chunk = rows.slice(i, i + BATCH_SIZE);
                    await dev.query(
                        `INSERT INTO ${quote(table)} (${colList}) SELECT ${colList} FROM json_populate_recordset(null::${quote(table)}, $1::json)`,
                        [JSON.stringify(chunk)],
                    );
                }
            }
            console.log(`${table}: ${rows.length} filas`);
        }

        await dev.query('COMMIT');
        console.log('\nClonación completada. Contraseña de todos los usuarios dev: valor de DEV_USER_PASSWORD.');
    } catch (error) {
        await dev.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        await prod.end();
        await dev.end();
    }
}

main().catch((error) => {
    console.error('Error:', error.message);
    process.exit(1);
});
