import http from 'node:http'

type Call = { method: string; path: string; body?: string }
type Answer = { status: number; code?: string; reused: boolean }

// Sends requests one after another over a single connection, as browsers and proxies do. A server
// that answers a request before it has read it all breaks the connection, and the next call fails.
export async function overOneConnection(server: string, calls: Call[], client?: string): Promise<Answer[]> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  const send = ({ method, path, body }: Call) =>
    new Promise<Answer>((resolve, reject) => {
      const headers = {
        ...(client ? { 'x-forwarded-for': client } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': body.length }),
      }
      const request = http.request(`${server}${path}`, { agent, method, headers }, (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => { text += chunk })
        response.on('end', () => {
          const { code } = JSON.parse(text) as { code?: string }
          resolve({ status: response.statusCode ?? 0, code, reused: request.reusedSocket })
        })
        response.on('error', reject)
      })
      request.on('error', reject)
      request.end(body)
    })
  try {
    const answers: Answer[] = []
    for (const call of calls) answers.push(await send(call))
    return answers
  } finally {
    agent.destroy()
  }
}
