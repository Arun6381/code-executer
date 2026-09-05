/**
 * Automated Verification Suite for EdxZone Code Runner
 * Runs end-to-end tests against the Express API endpoints.
 */

const http = require('http')
const { app } = require('./server')

function makeRequest(server, { method, path, body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const port = server.address().port
    const payload = body ? JSON.stringify(body) : null

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = ''
        res.on('data', (chunk) => (data += chunk))
        res.on('end', () => {
          try {
            const parsed = data ? JSON.parse(data) : {}
            resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: data })
          } catch (e) {
            resolve({ status: res.statusCode, headers: res.headers, body: data, raw: data })
          }
        })
      }
    )

    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

async function runTests() {
  console.log('🚀 Starting Automated Test Suite for EdxZone Code Runner...\n')
  let passed = 0
  let failed = 0

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  console.log(`📡 Test server running on ephemeral port ${port}\n`)

  async function test(name, fn) {
    try {
      await fn()
      console.log(`  ✅ PASS: ${name}`)
      passed++
    } catch (err) {
      console.error(`  ❌ FAIL: ${name}`)
      console.error(`     Error: ${err.message}`)
      failed++
    }
  }

  try {
    // 1. Health check
    await test('GET /health returns 200 and exact legacy keys', async () => {
      const res = await makeRequest(server, { method: 'GET', path: '/health' })
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`)
      const keys = Object.keys(res.body).sort()
      const expectedKeys = ['languages', 'node_stdin_test', 'runtime', 'status'].sort()
      if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
        throw new Error(`Keys do not match exact legacy format: ${keys.join(', ')}`)
      }
      if (res.body.status !== 'ok') throw new Error(`Expected status 'ok', got ${res.body.status}`)
    })

    // 2. Languages list
    await test('GET /languages returns exact {id, name} objects', async () => {
      const res = await makeRequest(server, { method: 'GET', path: '/languages' })
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`)
      for (const lang of res.body) {
        const keys = Object.keys(lang).sort()
        if (JSON.stringify(keys) !== JSON.stringify(['id', 'name'])) {
          throw new Error(`Unexpected language keys: ${keys.join(', ')}`)
        }
      }
    })

    // 3. Validation: Missing fields
    await test('POST /execute rejects empty payload with 400', async () => {
      const res = await makeRequest(server, { method: 'POST', path: '/execute', body: {} })
      if (res.status !== 400) throw new Error(`Expected 400, got ${res.status}`)
    })

    // 4. Validation: Unsupported language
    await test('POST /execute rejects unsupported language with 400', async () => {
      const res = await makeRequest(server, {
        method: 'POST',
        path: '/execute',
        body: { language: 'ruby', code: 'puts "hello"' },
      })
      if (res.status !== 400) throw new Error(`Expected 400, got ${res.status}`)
    })

    // 5. JavaScript execution (Node.js runtime)
    await test('POST /execute returns exact original keys', async () => {
      const res = await makeRequest(server, {
        method: 'POST',
        path: '/execute',
        body: { language: 'javascript', code: 'console.log("Hello EdxZone!");' },
      })
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`)
      const keys = Object.keys(res.body).sort()
      const expectedKeys = ['compile_output', 'memory', 'status', 'status_id', 'stderr', 'stdout', 'time'].sort()
      if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
        throw new Error(`POST /execute returned unexpected keys: ${keys.join(', ')}`)
      }
      if (res.body.status !== 'Accepted') throw new Error(`Expected Accepted, got ${res.body.status}`)
      if (res.body.stdout !== 'Hello EdxZone!') throw new Error(`Unexpected stdout: "${res.body.stdout}"`)
    })

    // 6. JavaScript execution with stdin piping
    await test('POST /execute correctly pipes stdin to process', async () => {
      const code = `
        const fs = require('fs');
        const input = fs.readFileSync(0, 'utf-8').trim();
        console.log('Echo: ' + input);
      `
      const res = await makeRequest(server, {
        method: 'POST',
        path: '/execute',
        body: { language: 'javascript', code, stdin: 'TestInput123' },
      })
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`)
      if (res.body.stdout !== 'Echo: TestInput123') throw new Error(`Unexpected stdout: "${res.body.stdout}"`)
    })

    // 7. JavaScript Runtime Error handling
    await test('POST /execute captures runtime errors cleanly', async () => {
      const res = await makeRequest(server, {
        method: 'POST',
        path: '/execute',
        body: { language: 'javascript', code: 'throw new Error("Deliberate Crash");' },
      })
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`)
      if (res.body.status !== 'Runtime Error') throw new Error(`Expected Runtime Error, got ${res.body.status}`)
      if (!res.body.stderr || !res.body.stderr.includes('Deliberate Crash')) {
        throw new Error(`Expected error in stderr, got: ${res.body.stderr}`)
      }
    })

    // 8. Buffer limit & OOM protection
    await test('POST /execute truncates runaway output safely without extra keys', async () => {
      const code = `
        for (let i = 0; i < 50000; i++) {
          process.stdout.write('A'.repeat(50));
        }
      `
      const res = await makeRequest(server, {
        method: 'POST',
        path: '/execute',
        body: { language: 'javascript', code },
      })
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`)
      const output = res.body.stdout || res.body.stderr || ''
      if (!output.includes('Output truncated')) {
        throw new Error('Expected buffer truncation notice in output')
      }
      const keys = Object.keys(res.body).sort()
      const expectedKeys = ['compile_output', 'memory', 'status', 'status_id', 'stderr', 'stdout', 'time'].sort()
      if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
        throw new Error(`Unexpected keys on truncated output: ${keys.join(', ')}`)
      }
    })

    // 9. Batch execution exact schema
    await test('POST /execute/batch returns exact original schema and result keys', async () => {
      const code = `
        const fs = require('fs');
        const lines = fs.readFileSync(0, 'utf-8').trim().split('\\n');
        for (const line of lines) {
          if (!line.trim()) continue;
          const [a, b] = line.trim().split(' ').map(Number);
          console.log(a + b);
        }
      `
      const testCases = [
        { input: '2 3', expected_output: '5', is_hidden: false },
        { input: '10 20', expected_output: '30', is_hidden: false },
        { input: '-5 5', expected_output: '0', is_hidden: true },
      ]
      const res = await makeRequest(server, {
        method: 'POST',
        path: '/execute/batch',
        body: { language: 'javascript', code, test_cases: testCases },
      })
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`)
      const batchKeys = Object.keys(res.body).sort()
      const expectedBatchKeys = ['compile_output', 'passed_count', 'results', 'status', 'total_count'].sort()
      if (JSON.stringify(batchKeys) !== JSON.stringify(expectedBatchKeys)) {
        throw new Error(`Batch response keys mismatch: ${batchKeys.join(', ')}`)
      }
      if (res.body.passed_count !== 3) throw new Error(`Expected 3 passed, got ${res.body.passed_count}`)
      const expectedResultKeys = ['actual_output', 'expected_output', 'input', 'is_hidden', 'passed', 'status', 'stderr', 'time'].sort()
      for (const item of res.body.results) {
        const itemKeys = Object.keys(item).sort()
        if (JSON.stringify(itemKeys) !== JSON.stringify(expectedResultKeys)) {
          throw new Error(`Result item keys mismatch: ${itemKeys.join(', ')}`)
        }
      }
    })

    // 10. Security headers verification (Helmet)
    await test('Security headers are set by Helmet', async () => {
      const res = await makeRequest(server, { method: 'GET', path: '/health' })
      if (!res.headers['x-dns-prefetch-control']) throw new Error('Missing x-dns-prefetch-control')
      if (!res.headers['x-frame-options']) throw new Error('Missing x-frame-options')
    })

    // 11. Swagger UI endpoint
    await test('GET /docs/ serves interactive Swagger UI HTML', async () => {
      const res = await makeRequest(server, { method: 'GET', path: '/docs/' })
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`)
      if (typeof res.raw !== 'string' || !res.raw.includes('swagger-ui')) {
        throw new Error('Response did not contain Swagger UI HTML')
      }
    })

    // 12. Raw OpenAPI 3.0 specification endpoint
    await test('GET /docs.json returns valid OpenAPI 3.0 specification', async () => {
      const res = await makeRequest(server, { method: 'GET', path: '/docs.json' })
      if (res.status !== 200) throw new Error(`Expected 200, got ${res.status}`)
      if (!res.body.openapi || !res.body.openapi.startsWith('3.')) {
        throw new Error(`Expected openapi version 3.x, got ${res.body.openapi}`)
      }
      if (!res.body.paths || !res.body.paths['/execute'] || !res.body.paths['/execute/batch']) {
        throw new Error('OpenAPI spec is missing required /execute paths')
      }
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    console.log('\n========================================')
    console.log(`Results: ${passed} passed, ${failed} failed`)
    console.log('========================================\n')
    if (failed > 0) process.exit(1)
  }
}

if (require.main === module) {
  runTests().catch((err) => {
    console.error('Fatal test error:', err)
    process.exit(1)
  })
}

module.exports = { runTests }
