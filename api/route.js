// Vercel serverless function - Node.js compatible
// Serves the Norsa server binary and static files

const http = require('http');
const fs = require('fs');
const path = require('path');

const DIST_DIR = './dist';
const BINARY_FILE = 'norsa-server';

function getContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const contentTypes = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json',
    '.wasm': 'application/wasm',
    '.txt': 'text/plain',
  };
  return contentTypes[ext] || 'application/octet-stream';
}

function serveStatic(req, res, filePath) {
  const contentType = getContentType(filePath);
  
  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOTDIR' || err.code === 'EISDIR') {
        res.statusCode = 404;
        res.end('Not found');
      } else {
        res.statusCode = 500;
        res.end('Server Error: ' + err.code);
      }
      return;
    }
    
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000');
    res.end(content);
  });
}

function serveBinary(req, res) {
  const binaryPath = path.join(process.cwd(), BINARY_FILE);
  
  fs.access(binaryPath, fs.constants.F_OK, (err) => {
    if (err) {
      res.statusCode = 404;
      res.end('Binary not found');
      return;
    }
    
    fs.readFile(binaryPath, (err, data) => {
      if (err) {
        res.statusCode = 500;
        res.end('Error reading binary');
        return;
      }
      
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename=norsa-server');
      res.setHeader('Content-Length', data.length);
      res.end(data);
    });
  });
}

function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  
  // Serve the binary at /binary endpoint
  if (pathname === '/binary') {
    return serveBinary(req, res);
  }
  
  // Serve static files from dist directory
  if (pathname === '/') pathname = '/index.html';
  
  const filePath = path.join(DIST_DIR, pathname);
  
  // Security: prevent directory traversal
  if (pathname.includes('..')) {
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }
  
  return serveStatic(req, res, filePath);
}

// Create HTTP server
const server = http.createServer(handleRequest);

// Set port from environment or default
const PORT = process.env.PORT || 8080;

server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});

module.exports = { server, handleRequest };