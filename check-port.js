const net = require('net');
const port = parseInt(process.env.PORT || '3000', 10) || 3000;
const probe = net.createServer();
probe.once('error', err => {
    process.exit(err.code === 'EADDRINUSE' ? 1 : 0);
});
probe.once('listening', () => probe.close(() => process.exit(0)));
probe.listen(port, '127.0.0.1');
