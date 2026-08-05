const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..', 'public');
const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };

http.createServer((req, res) => {
  const requested = req.url === '/' ? 'index.html' : req.url.split('?', 1)[0].replace(/^\//, '');
  const filename = path.resolve(root, requested);
  if (!filename.startsWith(`${root}${path.sep}`) && filename !== path.join(root, 'index.html')) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(filename, (error, content) => {
    if (error) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(filename)] || 'application/octet-stream' });
    res.end(content);
  });
}).listen(4173, '127.0.0.1');
