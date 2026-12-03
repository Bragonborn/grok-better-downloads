// Waits on behalf of the panel (see lib/steady-timer.js).
onmessage = (e) => setTimeout(() => postMessage(e.data.id), e.data.ms);
