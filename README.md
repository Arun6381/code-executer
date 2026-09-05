# EdxZone Code Runner

High-performance, secure code execution API for EdxZone. Designed for competitive programming and online code evaluation.

## Key Features & Optimizations

- **High-Performance In-Memory Execution**: Temporary code runs on RAM (`tmpfs` in Docker) for near-instant file writes and zero disk wear.
- **Resource & Memory Safety**:
  - Buffer capping (`512 KB`) with automatic process termination prevents infinite loops (`while(true) print(...)`) from exhausting server RAM.
  - Process tree termination (`taskkill` / `SIGKILL`) cleans up runaway processes.
  - Stdin stream error guards prevent unhandled `EPIPE` crashes.
- **Hardened Security**:
  - `helmet` HTTP security headers.
  - Multi-tier rate limiting for single and batch executions.
  - Non-root user (`node`) execution in containers.
  - Fork bomb defense (`pids_limit: 100`).
  - Strict payload size limits (100KB body, 50KB code).
- **Fast JVM & Compiler Tuning**:
  - GCC/G++ compilation with `-O2 -pipe`.
  - Python with `-u -B` (unbuffered, no bytecode disk overhead).
  - Java JVM tuning (`-XX:TieredStopAtLevel=1 -Xshare:on -Xms16m -Xmx256m`) for reduced cold-start latency.
- **Cross-Platform Compatibility**:
  - Seamlessly runs on Linux containers, VPS hosts, macOS, and Windows.
- **Network Efficiency**:
  - Gzip/Brotli `compression` middleware reduces payload transfer times for large batch grading results.
- **Automated Test Suite**:
  - Built-in end-to-end verification via `npm test`.

---

## Supported Languages

| Language   | Compiler / Runtime | Optimization Flags |
|------------|--------------------|--------------------|
| C          | GCC                | `-O2 -pipe -lm`    |
| C++        | G++ (C++17)        | `-O2 -pipe -std=c++17 -lm` |
| Python     | Python 3           | `-u -B`            |
| Java       | OpenJDK Headless   | `-XX:TieredStopAtLevel=1 -Xshare:on` |
| JavaScript | Node.js            | `--no-warnings`    |

---

## Quick Start (Local)

```bash
# 1. Install dependencies
npm install

# 2. Run automated test suite
npm test

# 3. Start development server
npm run dev

# 4. Start production server
npm start
```

---

## Docker Deployment

```bash
# Build and start container with Docker Compose
docker compose up -d --build

# Inspect logs
docker compose logs -f

# Check health
curl http://localhost:3001/health
```

---

## Environment Variables

| Variable             | Default                | Description                                         |
|----------------------|------------------------|-----------------------------------------------------|
| `PORT`               | `3001`                 | Server port                                         |
| `NODE_ENV`           | `production`           | Node environment (`production` or `development`)   |
| `ALLOWED_ORIGIN`     | `*`                    | Allowed CORS origin (or comma-separated list)       |
| `MAX_OUTPUT_BYTES`   | `524288` (512 KB)      | Output buffer limit before process truncation       |
| `RATE_LIMIT_EXECUTE` | `60`                   | Max `/execute` requests per minute per IP           |
| `RATE_LIMIT_BATCH`   | `30`                   | Max `/execute/batch` requests per minute per IP     |
| `TMP_DIR`            | System temp / `/tmp`   | Working directory for compiled files                |

---

## API Endpoints

### 1. `POST /execute`
Run code with optional standard input.

```json
{
  "language": "python",
  "code": "name = input(); print(f'Hello, {name}!')",
  "stdin": "EdxZone"
}
```

Response:
```json
{
  "stdout": "Hello, EdxZone!",
  "stderr": null,
  "compile_output": null,
  "status": "Accepted",
  "status_id": 3,
  "time": "0.038",
  "memory": null
}
```

### 2. `POST /execute/batch`
Run code against multiple test cases in a single request.

```json
{
  "language": "javascript",
  "code": "const [a, b] = require('fs').readFileSync(0, 'utf8').trim().split(' ').map(Number); console.log(a + b);",
  "test_cases": [
    { "input": "3 5", "expected_output": "8", "is_hidden": false },
    { "input": "10 20", "expected_output": "30", "is_hidden": false },
    { "input": "-5 5", "expected_output": "0", "is_hidden": true }
  ]
}
```

Response:
```json
{
  "compile_output": null,
  "status": "Accepted",
  "results": [
    { "passed": true, "input": "3 5", "expected_output": "8", "actual_output": "8", "time": "0.042", "status": "Accepted", "is_hidden": false },
    { "passed": true, "input": "10 20", "expected_output": "30", "actual_output": "30", "time": "0.039", "status": "Accepted", "is_hidden": false },
    { "passed": true, "input": "-5 5", "expected_output": "0", "actual_output": "0", "time": "0.038", "status": "Accepted", "is_hidden": true }
  ],
  "passed_count": 3,
  "total_count": 3
}
```

### 3. `GET /languages`
Returns available languages and runtime limits.

### 4. `GET /health`
Returns system status, memory metrics, and runtime health.

---

## Interactive Swagger UI / OpenAPI Testing

The API includes an interactive Swagger UI for running code, testing test-cases, and simulating submissions directly from your browser:

- **Swagger UI**: [`http://localhost:3001/docs`](http://localhost:3001/docs) or [`http://localhost:3001/api-docs`](http://localhost:3001/api-docs)
- **Raw OpenAPI 3.0 JSON**: [`http://localhost:3001/docs.json`](http://localhost:3001/docs.json)


