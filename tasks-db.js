import 'dotenv/config'
import { spawnSync } from 'node:child_process'

const databaseUrl = process.env.DATABASE_URL

if (!databaseUrl) {
    throw new Error('DATABASE_URL must be set before starting the app')
}

const databaseName = new URL(databaseUrl).pathname.replace(/^\//, '') || 'tasks'
const databaseHost = new URL(databaseUrl).hostname
const databasePassword = decodeURIComponent(new URL(databaseUrl).password || '')

const pgBootstrapScript = String.raw`
import { Client } from 'pg'

const client = new Client({ connectionString: process.env.DATABASE_URL })

await client.connect()

try {
    await client.query(
        'CREATE TABLE IF NOT EXISTS tasks (' +
            'id serial primary key, ' +
            'title text, ' +
            'done boolean' +
        ')'
    )

    const countResult = await client.query('SELECT COUNT(*)::int AS count FROM tasks')

    if (countResult.rows[0].count === 0) {
        await client.query(
            'INSERT INTO tasks (title, done) VALUES ($1, $2), ($3, $4), ($5, $6)',
            ['Code', true, 'Study', true, 'Review', false]
        )
    }
} finally {
    await client.end()
}

process.stdout.write(JSON.stringify({ ok: true, value: null }))
`

const pgQueryScript = String.raw`
import { Client } from 'pg'

const payload = JSON.parse(process.env.DB_QUERY_PAYLOAD ?? '{}')
const client = new Client({ connectionString: process.env.DATABASE_URL })

function formatError(error) {
    return {
        message: error?.message ?? String(error),
        stack: error?.stack ?? '',
    }
}

try {
    await client.connect()

    const result = await client.query(payload.sql, payload.params ?? [])
    let value

    if (payload.mode === 'all') {
        value = result.rows
    } else if (payload.mode === 'get') {
        value = result.rows[0] ?? null
    } else {
        value = {
            changes: result.rowCount ?? 0,
            lastInsertRowid: result.rows[0]?.id ?? null,
        }
    }

    process.stdout.write(JSON.stringify({ ok: true, value }))
} catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: formatError(error) }))
    process.exitCode = 1
} finally {
    await client.end().catch(() => {})
}
`

function runNodeScript(script, payload) {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
        env: {
            ...process.env,
            DATABASE_URL: databaseUrl,
            ...(payload ? { DB_QUERY_PAYLOAD: JSON.stringify(payload) } : {}),
        },
        encoding: 'utf8',
    })

    if (result.error) {
        throw result.error
    }

    const stdout = result.stdout?.trim()
    if (!stdout) {
        const stderr = result.stderr?.trim()
        throw new Error(stderr || 'Database command returned no output')
    }

    let parsed
    try {
        parsed = JSON.parse(stdout)
    } catch {
        throw new Error(stdout)
    }

    if (!parsed.ok) {
        const message = parsed.error?.message ?? 'Database command failed'
        throw new Error(message)
    }

    return parsed.value
}

function inlinePsqlValue(value) {
    if (value === null || value === undefined) {
        return 'NULL'
    }
    if (typeof value === 'boolean') {
        return value ? 'true' : 'false'
    }
    const str = String(value)
    if (/^\d+(\.\d+)?$/.test(str)) {
        return str
    }
    return `'${str.replace(/'/g, "''")}'`
}

function runDockerCommand(sql, variables) {
    for (const [name, value] of Object.entries(variables)) {
        sql = sql.split(`:${name}`).join(inlinePsqlValue(value))
    }

    const args = [
        'exec',
        '-i',
        'taskdb',
        'psql',
        '-U',
        'postgres',
        '-d',
        databaseName,
        '-X',
        '-q',
        '-t',
        '-A',
        '-v',
        'ON_ERROR_STOP=1',
    ]

    args.push('-c', sql)

    const result = spawnSync('docker', args, {
        env: process.env,
        encoding: 'utf8',
    })

    if (result.error) {
        throw result.error
    }

    if (result.status !== 0) {
        const stderr = result.stderr?.trim()
        throw new Error(stderr || 'Docker Postgres command failed')
    }

    const output = result.stdout?.trim() || ''
    if (!output) {
        return null
    }

    try {
        return JSON.parse(output)
    } catch {
        return output
    }
}

function normalizeSql(query) {
    let sql = query.trim()

    let index = 0
    sql = sql.replace(/\?/g, () => `$${++index}`)

    return sql
}

function quotePsqlValue(value) {
    if (value === null || value === undefined) {
        return ''
    }

    return String(value).replace(/'/g, "''")
}

function convertPlaceholdersForDocker(sql) {
    return sql.replace(/\$(\d+)/g, (_, number) => `:p${number}`)
}

function executeWithPg(query, params, mode) {
    const sql = normalizeSql(query)

    if (mode === 'run' && /^insert\s/i.test(sql) && !/\breturning\b/i.test(sql)) {
        return runNodeScript(pgQueryScript, {
            sql: `${sql} RETURNING id`,
            params,
            mode,
        })
    }

    return runNodeScript(pgQueryScript, { sql, params, mode })
}

function buildDockerQuery(query, params, mode) {
    const sql = convertPlaceholdersForDocker(normalizeSql(query))
    const variableMap = {}

    params.forEach((value, index) => {
        variableMap[`p${index + 1}`] = quotePsqlValue(value)
    })

    if (mode === 'all') {
        return {
            sql: `SELECT COALESCE(json_agg(row_to_json(_rows)), '[]'::json) AS value FROM (${sql}) AS _rows`,
            variables: variableMap,
        }
    }

    if (mode === 'get') {
        return {
            sql: `SELECT COALESCE((SELECT row_to_json(_row) FROM (${sql} LIMIT 1) AS _row), 'null'::json) AS value`,
            variables: variableMap,
        }
    }

    if (/^insert\s/i.test(sql)) {
        return {
            sql: `WITH inserted AS (${sql} RETURNING id) SELECT json_build_object('changes', COUNT(*), 'lastInsertRowid', MAX(id)) AS value FROM inserted`,
            variables: variableMap,
        }
    }

    if (/^update\s/i.test(sql) || /^delete\s/i.test(sql)) {
        return {
            sql: `WITH affected AS (${sql} RETURNING 1) SELECT json_build_object('changes', COUNT(*), 'lastInsertRowid', NULL) AS value FROM affected`,
            variables: variableMap,
        }
    }

    return {
        sql,
        variables: variableMap,
    }
}

function executeWithDocker(query, params, mode) {
    const { sql, variables } = buildDockerQuery(query, params, mode)
    return runDockerCommand(sql, variables)
}

function shouldFallbackToDocker(error) {
    const message = error?.message ?? String(error)
    return /password authentication failed|no pg_hba\.conf entry|server does not support ssl connections|ECONNREFUSED|ENOTFOUND|ETIMEDOUT/i.test(message)
}

let backend = 'pg'

try {
    executeWithPg('SELECT 1', [], 'get')
    runNodeScript(pgBootstrapScript)
} catch (error) {
    if (!shouldFallbackToDocker(error)) {
        throw error
    }

    backend = 'docker'
    const bootstrap = buildDockerQuery(
        'CREATE TABLE IF NOT EXISTS tasks (id serial primary key, title text, done boolean)',
        [],
        'run'
    )
    runDockerCommand(bootstrap.sql, bootstrap.variables)

    const seedCheck = runDockerCommand(
        'SELECT json_build_object(\'count\', COUNT(*)) AS value FROM tasks',
        {}
    )

    if (seedCheck?.count === 0) {
        runDockerCommand(
            'INSERT INTO tasks (title, done) VALUES (\'Code\', true), (\'Study\', true), (\'Review\', false)',
            {}
        )
    }
}

function executePrepared(query, params, mode) {
    if (backend === 'pg') {
        try {
            return executeWithPg(query, params, mode)
        } catch (error) {
            if (!shouldFallbackToDocker(error)) {
                throw error
            }

            backend = 'docker'
        }
    }

    return executeWithDocker(query, params, mode)
}

const db = {
    prepare(query) {
        return {
            all: (...params) => executePrepared(query, params, 'all'),
            get: (...params) => executePrepared(query, params, 'get'),
            run: (...params) => executePrepared(query, params, 'run'),
        }
    },
}

export default db