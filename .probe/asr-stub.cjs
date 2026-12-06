const http = require('node:http')
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const size = Buffer.concat(chunks).length
    console.log(new Date().toISOString(), req.method, req.url, 'bytes=' + size)
    if (req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ text: '（本地假识别服务）我在这边说话，链路是通的。', model: 'stub' }))
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ok":true}')
    }
  })
})
server.listen(8080, '127.0.0.1', () => console.log('stub asr on 127.0.0.1:8080'))
setTimeout(() => server.close(), 120000)
