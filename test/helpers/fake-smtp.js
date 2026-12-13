import net from "node:net"

/**
 * A scriptable SMTP server on 127.0.0.1. `rcpt(address)` returns the reply line for RCPT TO.
 * Every command received is recorded in `commands`, so tests can prove DATA was never sent.
 */
export async function startFakeSmtp({
  greeting = "220 fake.test ESMTP ready",
  ehlo = ["250-fake.test", "250 8BITMIME"],
  mailFrom = () => "250 2.1.0 OK",
  rcpt = () => "250 2.1.5 OK",
} = {}) {
  const commands = []
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8")
    socket.write(`${greeting}\r\n`)
    let buffer = ""
    socket.on("error", () => {})
    socket.on("data", (chunk) => {
      buffer += chunk
      let i
      while ((i = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 2)
        commands.push(line)
        const upper = line.toUpperCase()
        if (upper.startsWith("EHLO")) socket.write(`${ehlo.join("\r\n")}\r\n`)
        else if (upper.startsWith("HELO")) socket.write("250 fake.test\r\n")
        else if (upper.startsWith("MAIL FROM")) socket.write(`${mailFrom(line)}\r\n`)
        else if (upper.startsWith("RCPT TO")) socket.write(`${rcpt(line.slice(line.indexOf("<") + 1, line.lastIndexOf(">")))}\r\n`)
        else if (upper === "RSET") socket.write("250 2.0.0 Reset\r\n")
        else if (upper === "QUIT") (socket.write("221 2.0.0 Bye\r\n"), socket.end())
        else socket.write("502 5.5.2 Command not recognized\r\n")
      }
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: server.address().port,
    commands,
    close: () => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))),
  }
}

/** A port nothing listens on, for "connection refused" tests. */
export async function closedPort() {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}
