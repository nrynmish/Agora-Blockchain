// Makes every notification fail, to test errors the handlers don't expect.
const { Namespace } = require("socket.io");

Namespace.prototype.emit = () => {
  throw new Error("emit failed");
};
