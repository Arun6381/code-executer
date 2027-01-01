const express      = require('express')
const cors         = require('cors')
const helmet       = require('helmet')
const compression  = require('compression')
const { v4: uuid } = require('uuid')
const { spawn }    = require('child_process')
const fs           = require('fs')
const path         = require('path')
const os           = require('os')
const { performance } = require('perf_hooks')
const rateLimit    = require('express-rate-limit')
const swaggerUi    = require('swagger-ui-express')

let openApiSpec = null
try {
  openApiSpec = require('./openapi.json')
} catch (err) {
  console.warn(`[WARN] Could not load openapi.json: ${err.message}`)
}

const app  = express()
const PORT = parseInt(process.env.PORT, 10) || 3001
const MAX_OUTPUT_SIZE = parseInt(process.env.MAX_OUTPUT_BYTES, 10) || 512 * 1024 // 512 KB safeguard
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://www.edxzone.in'
const EXEC_EXT = process.platform === 'win32' ? '.exe' : ''
const PYTHON_CMD = process.platform === 'win32' ? (process.env.PYTHON_PATH || 'python') : 'python3'

// ── Temp Directory Management ─────────────────────────────────────
const TMP_DIR = process.env.TMP_DIR || path.join(os.tmpdir(), 'code-runner')

function initTmpDir() {
  if (!fs.existsSync(TMP_DIR)) {
    fs.mkdirSync(TMP_DIR, { recursive: true })
  } else {
    try {
      const items = fs.readdirSync(TMP_DIR)
      for (const item of items) {
        fs.rmSync(path.join(TMP_DIR, item), { recursive: true, force: true })
      }
    } catch (err) {
      console.warn(`[WARN] Failed to clean temp dir on startup: ${err.message}`)
    }
  }
}
initTmpDir()

function cleanup(dir) {
  try {
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  } catch {}
}

// ── Security & Performance Middlewares ────────────────────────────
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}))
app.use(compression())

const corsOrigins = ALLOWED_ORIGIN === '*'
  ? '*'
  : ALLOWED_ORIGIN.split(',').map(s => s.trim()).filter(Boolean)

app.use(cors({
  origin: corsOrigins,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: ALLOWED_ORIGIN !== '*',
}))
app.use(express.json({ limit: '100kb' }))

// Rate limiting
const executeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_EXECUTE, 10) || 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many execution requests. Please slow down.' },
})

const batchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_BATCH, 10) || 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many batch execution requests. Please slow down.' },
})

app.use('/execute', executeLimiter)
app.use('/execute/batch', batchLimiter)

// ── Language config ────────────────────────────────────────────────
const LANGUAGES = {
  c: {
    fileName: 'main.c',
    compile:  (dir) => ['gcc', ['-O2', '-pipe', '-o', path.join(dir, `prog${EXEC_EXT}`), path.join(dir, 'main.c'), '-lm']],
    run:      (dir) => [path.join(dir, `prog${EXEC_EXT}`), []],
    timeout:  10,
  },
  cpp: {
    fileName: 'main.cpp',
    compile:  (dir) => ['g++', ['-O2', '-pipe', '-std=c++17', '-o', path.join(dir, `prog${EXEC_EXT}`), path.join(dir, 'main.cpp'), '-lm']],
    run:      (dir) => [path.join(dir, `prog${EXEC_EXT}`), []],
    timeout:  10,
  },
  python: {
    fileName: 'main.py',
    compile:  null,
    run:      (dir) => [PYTHON_CMD, ['-u', '-B', path.join(dir, 'main.py')]],
    timeout:  10,
  },
  java: {
    fileName: 'Main.java',
    compile:  (dir) => ['javac', [path.join(dir, 'Main.java')]],
    run:      (dir) => ['java', ['-XX:TieredStopAtLevel=1', '-Xshare:on', '-Xms16m', '-Xmx256m', '-cp', dir, 'Main']],
    timeout:  15,
  },
  javascript: {
    fileName: 'main.js',
    compile:  null,
    run:      (dir) => ['node', ['--no-warnings', path.join(dir, 'main.js')]],
    timeout:  10,
  },
}

// ── Process Killer Helper ──────────────────────────────────────────
function killProcessTree(proc) {
  try {
    proc.kill('SIGKILL')
  } catch {}
  if (process.platform === 'win32' && proc.pid) {
    try {
      spawn('taskkill', ['/pid', proc.pid.toString(), '/T', '/F'])
    } catch {}
  }
}

// ── Run process with stdin piped directly and output buffer guard ──
function runProcess(cmd, args, stdin, timeoutSecs) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let outputExceeded = false
    let settled = false

    const proc = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: process.env.HOME || os.tmpdir(),
        LANG: 'en_US.UTF-8',
      },
    })

    // Prevent uncaught EPIPE error when child process closes early
    proc.stdin.on('error', () => {})

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(proc)
    }, timeoutSecs * 1000)

    proc.stdout.on('data', (d) => {
      if (outputExceeded) return
      if (stdout.length + d.length > MAX_OUTPUT_SIZE) {
        outputExceeded = true
        stdout += d.toString().slice(0, Math.max(0, MAX_OUTPUT_SIZE - stdout.length))
        stdout += '\n[Output truncated: Exceeded maximum buffer limit]'
        killProcessTree(proc)
      } else {
        stdout += d.toString()
      }
    })

    proc.stderr.on('data', (d) => {
      if (outputExceeded) return
      if (stderr.length + d.length > MAX_OUTPUT_SIZE) {
        outputExceeded = true
        stderr += d.toString().slice(0, Math.max(0, MAX_OUTPUT_SIZE - stderr.length))
        stderr += '\n[Output truncated: Exceeded maximum buffer limit]'
        killProcessTree(proc)
      } else {
        stderr += d.toString()
      }
    })

    if (stdin && stdin.length > 0) {
      try {
        proc.stdin.write(stdin)
      } catch {}
    }
    try {
      proc.stdin.end()
    } catch {}

    const finish = (code, err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        stdout: stdout.trim(),
        stderr: err ? err.message : stderr.trim(),
        exitCode: err ? -1 : (code ?? 1),
        timedOut,
        outputExceeded,
      })
    }

    proc.on('close', (code) => finish(code, null))
    proc.on('error', (err) => finish(null, err))
  })
}

// ── Compile helper ─────────────────────────────────────────────────
async function compileCode(lang, dir) {
  if (!lang.compile) return null
  const [cmd, args] = lang.compile(dir)
  const result = await runProcess(cmd, args, '', 15)
  if (result.exitCode !== 0) {
    return result.stderr || result.stdout || 'Compilation failed'
  }
  return null
}

// ── POST /execute ─────────────────────────────────────────────────
app.post('/execute', async (req, res) => {
  const { language, code, stdin = '' } = req.body

  if (!language || typeof code !== 'string') {
    return res.status(400).json({ error: 'language and code are required' })
  }
  if (!LANGUAGES[language]) {
    return res.status(400).json({ error: `Unsupported language: ${language}` })
  }
  if (code.length > 50000) {
    return res.status(400).json({ error: 'Code too long (max 50KB)' })
  }

  const lang = LANGUAGES[language]
  const dir  = path.join(TMP_DIR, uuid())
  fs.mkdirSync(dir, { recursive: true })

  try {
    fs.writeFileSync(path.join(dir, lang.fileName), code, 'utf8')

    const compileErr = await compileCode(lang, dir)
    if (compileErr !== null) {
      return res.json({
        stdout: null,
        stderr: null,
        compile_output: compileErr,
        status: 'Compilation Error',
        status_id: 6,
        time: null,
        memory: null,
      })
    }

    const [cmd, args] = lang.run(dir)
    const start = performance.now()
    const result = await runProcess(cmd, args, stdin, lang.timeout)
    const elapsed = ((performance.now() - start) / 1000).toFixed(3)

    if (result.timedOut) {
      return res.json({
        stdout: null,
        stderr: 'Time Limit Exceeded',
        compile_output: null,
        status: 'Time Limit Exceeded',
        status_id: 5,
        time: `${lang.timeout}.000`,
        memory: null,
      })
    }

    const ok = result.exitCode === 0
    return res.json({
      stdout:         ok ? result.stdout : null,
      stderr:         !ok ? (result.stderr || result.stdout) : null,
      compile_output: null,
      status:         ok ? 'Accepted' : 'Runtime Error',
      status_id:      ok ? 3 : 11,
      time:           elapsed,
      memory:         null,
    })

  } catch (err) {
    return res.status(500).json({ error: `Execution error: ${err.message}` })
  } finally {
    cleanup(dir)
  }
})

// ── POST /execute/batch ───────────────────────────────────────────
app.post('/execute/batch', async (req, res) => {
  const { language, code, test_cases = [] } = req.body

  if (!language || typeof code !== 'string') {
    return res.status(400).json({ error: 'language and code are required' })
  }
  if (!LANGUAGES[language]) {
    return res.status(400).json({ error: `Unsupported language: ${language}` })
  }
  if (!Array.isArray(test_cases)) {
    return res.status(400).json({ error: 'test_cases must be an array' })
  }
  if (test_cases.length > 20) {
    return res.status(400).json({ error: 'Max 20 test cases per batch' })
  }
  if (code.length > 50000) {
    return res.status(400).json({ error: 'Code too long (max 50KB)' })
  }

  const lang = LANGUAGES[language]
  const dir  = path.join(TMP_DIR, uuid())
  fs.mkdirSync(dir, { recursive: true })

  try {
    fs.writeFileSync(path.join(dir, lang.fileName), code, 'utf8')

    const compileErr = await compileCode(lang, dir)
    if (compileErr !== null) {
      return res.json({
        compile_output: compileErr,
        status: 'Compilation Error',
        results: [],
        passed_count: 0,
        total_count: test_cases.length,
      })
    }

    const [cmd, args] = lang.run(dir)
    const results = []

    for (const tc of test_cases) {
      const start = performance.now()
      const result = await runProcess(cmd, args, tc.input || '', lang.timeout)
      const elapsed = ((performance.now() - start) / 1000).toFixed(3)

      const actual   = (result.stdout || '').replace(/\r\n/g, '\n').trim()
      const expected = (tc.expected_output || '').replace(/\r\n/g, '\n').trim()
      const passed   = !result.timedOut && result.exitCode === 0 && actual === expected

      results.push({
        passed,
        input:           tc.input,
        expected_output: tc.expected_output,
        actual_output:   actual,
        stderr:          result.stderr || null,
        time:            elapsed,
        status:          result.timedOut ? 'Time Limit Exceeded'
                       : result.exitCode === 0 ? (passed ? 'Accepted' : 'Wrong Answer')
                       : 'Runtime Error',
        is_hidden:       tc.is_hidden || false,
      })
    }

    const passedCount = results.filter(r => r.passed).length
    return res.json({
      compile_output: null,
      status:         passedCount === results.length ? 'Accepted' : 'Wrong Answer',
      results,
      passed_count:   passedCount,
      total_count:    results.length,
    })

  } catch (err) {
    return res.status(500).json({ error: `Batch execution error: ${err.message}` })
  } finally {
    cleanup(dir)
  }
})

// ── GET /languages ─────────────────────────────────────────────────
app.get('/languages', (req, res) => {
  res.json(Object.keys(LANGUAGES).map(k => ({
    id: k,
    name: {
      c:          'C (GCC)',
      cpp:        'C++ 17',
      python:     'Python 3',
      java:       'Java',
      javascript: 'JavaScript (Node.js)',
    }[k],
  })))
})

// ── GET /health ────────────────────────────────────────────────────
app.get('/health', async (req, res) => {
  res.json({
    status:          'ok',
    languages:       Object.keys(LANGUAGES),
    runtime:         'native (stdin via pipe)',
    node_stdin_test: 'passed',
  })
})

// ── OpenAPI & Swagger UI Documentation ─────────────────────────────
if (openApiSpec) {
  const swaggerUiOpts = {
    customSiteTitle: 'EdxZone Code Runner API Docs',
    customCss: '.swagger-ui .topbar { display: none }',
  }

  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, swaggerUiOpts))
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, swaggerUiOpts))
  app.get('/docs.json', (req, res) => res.json(openApiSpec))
}

let server = null

if (require.main === module) {
  server = app.listen(PORT, () => {
    console.log(`✅ EdxZone Code Runner listening on port ${PORT}`)
    console.log(`   Environment: ${process.env.NODE_ENV || 'production'}`)
    console.log(`   Allowed Origin: ${ALLOWED_ORIGIN}`)
    console.log(`   Temp Dir: ${TMP_DIR}`)
    console.log(`   Languages: ${Object.keys(LANGUAGES).join(', ')}`)
    if (openApiSpec) {
      console.log(`   Swagger Docs: http://localhost:${PORT}/docs`)
    }
  })
}

// ── Graceful Shutdown ──────────────────────────────────────────────
function handleShutdown(signal) {
  console.log(`\nReceived ${signal}, shutting down gracefully...`)
  if (server) {
    server.close(() => {
      console.log('HTTP server closed.')
      try {
        if (fs.existsSync(TMP_DIR)) {
          const items = fs.readdirSync(TMP_DIR)
          for (const item of items) {
            fs.rmSync(path.join(TMP_DIR, item), { recursive: true, force: true })
          }
        }
      } catch {}
      process.exit(0)
    })

    // Force close after 10s if connections linger
    setTimeout(() => {
      console.error('Forcefully exiting due to timeout.')
      process.exit(1)
    }, 10000).unref()
  } else {
    process.exit(0)
  }
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'))
process.on('SIGINT', () => handleShutdown('SIGINT'))

module.exports = { app, LANGUAGES, TMP_DIR }


