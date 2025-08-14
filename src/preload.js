const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
    getServerPort: () => new Promise((resolve) => {
        ipcRenderer.once('server-port', (event, port) => {
            resolve(port);
        });
        ipcRenderer.send('get-server-port');
    })
});