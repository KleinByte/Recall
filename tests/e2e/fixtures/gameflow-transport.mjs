import { EventEmitter } from "node:events"

const player = { puuid: "test-player", summonerId: 11, gameName: "Demo", tagLine: "TST" }
const game = { gameId: 0, time: 367, level: 9 }
let reads = 0
let snapshots = 0
let socket

globalThis.gameflowFixture = ({ phase, eventId, signedInAs, ...changes }) => {
  if (signedInAs) player.puuid = signedInAs
  Object.assign(game, changes)
  if (phase) {
    socket.emit("message", Buffer.from(JSON.stringify([
      8, "OnJsonApiEvent_lol-gameflow_v1_session",
      { eventType: "Update", data: { phase, gameData: { gameId: eventId } } },
    ])))
  }
  return { reads, snapshots }
}

export class WebSocket extends EventEmitter {
  constructor() {
    super()
    socket = this
    queueMicrotask(() => this.emit("open"))
  }
  send() {}
  terminate() {}
}

export class Agent {
  destroy() {}
}

function body(path) {
  switch (path) {
    case "/lol-summoner/v1/current-summoner": return player
    case "/riotclient/region-locale": return { region: "NA" }
    case "/lol-gameflow/v1/gameflow-phase": return "InProgress"
    case "/lol-patch/v1/game-version": return "16.24.0"
    case "/lol-gameflow/v1/session":
      reads++
      return {
        phase: "InProgress",
        gameData: {
          gameId: game.gameId, gameMode: game.practice ? "PRACTICETOOL" : "CLASSIC",
          mapId: 11, queue: { id: game.practice ? 3140 : 420 },
          teamOne: [{ championId: 22, puuid: player.puuid }],
          teamTwo: game.practice ? [] : [{ championId: 84, puuid: "enemy" }],
        },
      }
    case "/liveclientdata/allgamedata":
      snapshots++
      return {
        gameData: { gameTime: game.time, gameMode: "CLASSIC", mapNumber: 11 },
        activePlayer: { riotId: "Demo#TST", level: game.level },
        allPlayers: [
          { riotId: "Demo#TST", championName: "Ashe", team: "ORDER", level: game.level, scores: {} },
          { riotId: "Bot#TST", championName: "Akali", team: "CHAOS", level: 7, scores: {} },
        ],
        events: { Events: [] },
      }
  }
  if (path.includes("match-history")) return { games: { games: [] } }
  if (/queues|champion|challenges/.test(path)) return []
}

export function request(options, callback) {
  const req = new EventEmitter()
  req.setTimeout = () => req
  req.destroy = () => {}
  req.end = () => queueMicrotask(() => {
    const value = body(options.path)
    const res = new EventEmitter()
    res.statusCode = value === undefined ? 404 : 200
    callback(res)
    res.emit("data", Buffer.from(JSON.stringify(value ?? {})))
    res.emit("end")
  })
  return req
}
