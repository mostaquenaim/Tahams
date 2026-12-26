import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import axios from 'axios';
import { BuyingHistoryEntity } from 'src/Global/Entities/buyingHistory.entity';
import { PathaoHistoryEntity } from 'src/Global/Entities/pathao-history.entity';
import { In, Repository } from 'typeorm';
import {
  DeliveryHistory,
  normalizeBdPhone,
  parseUserSuccess,
  withRatio,
} from './pathao-history';

// Pathao's merchant panel API, not the documented courier API
// (PATHAO_BASE_URL): it has its own login and token. Undocumented, so it may
// change or stop without notice.
const PANEL_URL = 'https://merchant.pathao.com/api/v1';
const TIMEOUT_MS = 15000;
const DEFAULT_TOKEN_SECONDS = 60 * 60;

// The same merchant account books our parcels, so stay well inside Pathao's
// limits: it answered 429 after about 10 lookups in one minute (2026-12-25).
export const REUSE_MS = 24 * 60 * 60 * 1000; // a saved answer this fresh is reused
export const MAX_PER_MINUTE = 5;
export const PAUSE_MS = 5 * 60 * 1000; // after a 429 or a refused login

type SavedHistory = DeliveryHistory & { checkedAt: Date };

// Failures never reach the browser as Pathao's own status: a 401 from here
// would make the admin panel think the admin's session ended and log them out.
@Injectable()
export class PathaoHistoryService {
  private readonly logger = new Logger(PathaoHistoryService.name);
  private token: { value: string; expiresAt: number } | null = null;
  private login: Promise<string> | null = null; // shared by concurrent callers
  private recentCalls: number[] = []; // times of the last minute's lookups
  private pausedUntil = 0;

  constructor(
    @InjectRepository(PathaoHistoryEntity)
    private readonly saved: Repository<PathaoHistoryEntity>,
    @InjectRepository(BuyingHistoryEntity)
    private readonly orders: Repository<BuyingHistoryEntity>,
  ) {}

  // Saved answers for these orders, by order id. Never calls Pathao; an
  // order whose number was never looked up is left out.
  async savedForOrders(orderIds: number[]) {
    const result: Record<number, SavedHistory> = {};
    if (orderIds.length === 0) return result;

    const orders = await this.orders.find({
      where: { id: In(orderIds) },
      select: { id: true, phone_no: true },
    });
    const phoneOf = new Map(
      orders.map((o) => [o.id, normalizeBdPhone(o.phone_no)]),
    );
    const phones = [...new Set([...phoneOf.values()].filter(Boolean))];
    if (phones.length === 0) return result;

    const rows = await this.saved.find({ where: { phone: In(phones) } });
    const byPhone = new Map(rows.map((row) => [row.phone, row]));
    for (const [id, phone] of phoneOf) {
      const row = byPhone.get(phone);
      if (row) result[id] = this.fromRow(row);
    }
    return result;
  }

  private fromRow(row: PathaoHistoryEntity): SavedHistory {
    return {
      phone: row.phone,
      found: row.found,
      ...withRatio(row.total, row.delivered),
      rating: row.rating,
      checkedAt: row.checkedAt,
    };
  }

  // Refuses the lookup before it reaches Pathao
  private takeSlot() {
    const now = Date.now();
    this.recentCalls = this.recentCalls.filter((t) => now - t < 60 * 1000);
    const waitMs =
      now < this.pausedUntil
        ? this.pausedUntil - now
        : this.recentCalls.length >= MAX_PER_MINUTE
          ? this.recentCalls[0] + 60 * 1000 - now
          : 0;
    if (waitMs > 0) {
      const seconds = Math.ceil(waitMs / 1000);
      const wait =
        seconds > 90 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} seconds`;
      throw new HttpException(
        `Pathao checks are paused to protect the account. Try again in ${wait}.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.recentCalls.push(now);
  }

  async lookup(phoneInput: unknown): Promise<SavedHistory> {
    const phone = normalizeBdPhone(phoneInput);
    if (!phone) {
      throw new BadRequestException(
        'This is not a valid Bangladeshi mobile number.',
      );
    }

    const row = await this.saved.findOne({ where: { phone } });
    if (row && Date.now() - row.checkedAt.getTime() < REUSE_MS) {
      return this.fromRow(row);
    }
    this.takeSlot();

    let body: any;
    try {
      body = await this.fetchHistory(phone, await this.getToken());
    } catch (err) {
      if (err?.response?.status !== 401) throw this.lookupFailed(err);
      // token revoked early: log in again, once
      this.token = null;
      const token = await this.getToken();
      try {
        body = await this.fetchHistory(phone, token);
      } catch (retryErr) {
        throw this.lookupFailed(retryErr);
      }
    }

    const history = parseUserSuccess(phone, body);
    if (!history) {
      this.logger.error(
        `Unknown answer shape, data keys: ${Object.keys(body?.data ?? {})}, ` +
          `customer: ${typeof body?.data?.customer}, ` +
          `customer_rating: ${typeof body?.data?.customer_rating}`,
      );
      throw new BadGatewayException(
        'Pathao sent an answer we could not read. Its API may have changed.',
      );
    }
    const checkedAt = new Date();
    await this.save(history, checkedAt);
    return { ...history, checkedAt };
  }

  // Staff still get the answer if saving it fails
  private async save(history: DeliveryHistory, checkedAt: Date) {
    try {
      await this.saved.save({
        phone: history.phone,
        found: history.found,
        total: history.total,
        delivered: history.delivered,
        rating: history.rating?.slice(0, 60) ?? null,
        checkedAt,
      });
    } catch (err) {
      this.logger.error(`Could not save the answer: ${err?.message}`);
    }
  }

  private async fetchHistory(phone: string, token: string) {
    const res = await axios.post(
      `${PANEL_URL}/user/success`,
      { phone },
      {
        headers: { Authorization: `Bearer ${token}` },
        timeout: TIMEOUT_MS,
      },
    );
    return res.data;
  }

  private async getToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) {
      return this.token.value;
    }
    if (!this.login) {
      this.login = this.logIn().finally(() => {
        this.login = null;
      });
    }
    return this.login;
  }

  private async logIn(): Promise<string> {
    const username =
      process.env.PATHAO_MERCHANT_USERNAME || process.env.PATHAO_USERNAME;
    const password =
      process.env.PATHAO_MERCHANT_PASSWORD || process.env.PATHAO_PASSWORD;
    if (!username || !password) {
      throw new ServiceUnavailableException(
        'Pathao merchant login is not set up on the server.',
      );
    }

    let data: any;
    try {
      const res = await axios.post(
        `${PANEL_URL}/login`,
        { username, password },
        { timeout: TIMEOUT_MS },
      );
      data = res.data;
    } catch (err) {
      // never log err itself: its config holds the password
      const status = err?.response?.status;
      this.logger.error(`Login failed: ${status ?? err?.code}`);
      // Pathao answers wrong credentials with 400
      const refused = [400, 401, 403, 422].includes(status);
      // repeated wrong logins could lock the account
      if (refused || status === 429) this.pausedUntil = Date.now() + PAUSE_MS;
      throw new BadGatewayException(
        refused
          ? 'Pathao refused the login. Check the Pathao email and password on the server.'
          : 'Could not reach Pathao. Try again in a minute.',
      );
    }

    const value = String(data?.access_token ?? '').trim();
    if (!value) {
      this.logger.error('Login answer had no access_token');
      throw new BadGatewayException('Could not log in to Pathao.');
    }
    const seconds = Number(data.expires_in) || DEFAULT_TOKEN_SECONDS;
    // a minute early, so it can't expire mid-request
    this.token = { value, expiresAt: Date.now() + (seconds - 60) * 1000 };
    return value;
  }

  private lookupFailed(err: any) {
    // our own login errors already carry the right message
    if (typeof err?.getStatus === 'function') return err;
    const status = err?.response?.status;
    this.logger.error(`Lookup failed: ${status ?? err?.code}`);
    if (status === 429) this.pausedUntil = Date.now() + PAUSE_MS;
    return new BadGatewayException(
      status === 429
        ? 'Pathao is limiting requests. Try again in 5 minutes.'
        : 'Could not get the delivery history from Pathao. Try again.',
    );
  }
}
