const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

module.exports = function (name) {
    let server;

    this.start = function () {
        const dirHash = crypto.createHash('sha1').update(__dirname).digest('hex').slice(0, 8);
        const sockPath = process.platform === 'win32'
            ? `\\\\.\\pipe\\shatari-${name}-${dirHash}`
            : path.join(os.tmpdir(), `${name}-${dirHash}.sock`);

        return new Promise((resolve, reject) => {
            const client = net.connect({path: sockPath}, () => {
                client.write('attempt', () => {
                    client.destroy();
                    reject('Already running');
                });
            });

            client.on('error', () => {
                if (process.platform !== 'win32') {
                    try {
                        fs.unlinkSync(sockPath);
                    } catch (e) {
                        if (e.code !== 'ENOENT') {
                            return reject(e);
                        }
                    }
                }

                server = net.createServer(() => {});
                server.on('error', (err) => {
                    reject(err);
                });
                server.listen(sockPath, () => {
                    resolve();
                });
            });
        });
    };

    this.finish = function () {
        if (server) {
            server.close();
        }
    };
};
