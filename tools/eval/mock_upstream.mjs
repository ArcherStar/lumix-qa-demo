import http from 'node:http'

const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    const auth = req.headers['authorization'] || ''
    let sys = ''
    try {
      sys = JSON.parse(raw).messages[0].content
    } catch {}
    console.log('MOCK', req.method, req.url, 'auth=' + auth, 'kind=' + (sys.includes('检索助手') ? 'rewrite' : 'answer'))
    const content = sys.includes('检索助手') ? '{"keywords":["麦克风","录音电平"]}' : '1. 进入音频设置调整录音电平。[1]'
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
})
server.listen(9999, '127.0.0.1', () => console.log('mock listening'))
