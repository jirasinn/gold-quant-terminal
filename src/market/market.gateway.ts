import { OnEvent } from '@nestjs/event-emitter';
import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { GOLD_TICK_EVENT, GoldTick, MarketService } from './market.service';

export const POSITION_CLOSED_EVENT = 'position.closed';

@WebSocketGateway({ cors: { origin: '*' } })
export class MarketGateway implements OnGatewayConnection {
  @WebSocketServer()
  server: Server;

  constructor(private readonly market: MarketService) {}

  handleConnection(client: Socket): void {
    const latest = this.market.getLatest();
    if (latest) {
      client.emit('gold:tick', latest);
    }
  }

  @OnEvent(GOLD_TICK_EVENT)
  broadcastTick(tick: GoldTick): void {
    if (!this.server) return;
    this.server.emit('gold:tick', tick);
  }

  @OnEvent(POSITION_CLOSED_EVENT)
  broadcastPositionClosed(payload: unknown): void {
    if (!this.server) return;
    this.server.emit('position:closed', payload);
  }

  @OnEvent('bot.activity')
  broadcastBotActivity(payload: unknown): void {
    if (!this.server) return;
    this.server.emit('bot:activity', payload);
  }
}
