import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { SignJWT, jwtVerify } from 'jose';

export class CryptoService {
  private readonly masterKey: Buffer;

  constructor(dataDir: string, envMasterKey?: string) {
    if (envMasterKey && envMasterKey.trim().length >= 16) {
      this.masterKey = crypto.createHash('sha256').update(envMasterKey.trim()).digest();
      return;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const keyFile = path.join(dataDir, '.master.key');
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      this.masterKey = Buffer.from(hex, 'hex');
    } else {
      this.masterKey = crypto.randomBytes(32);
      fs.writeFileSync(keyFile, this.masterKey.toString('hex'), { mode: 0o600 });
      try {
        fs.chmodSync(keyFile, 0o600);
      } catch {
        // ignore chmod failures on restricted filesystems
      }
    }
  }

  encryptSecret(plaintext: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
  }

  decryptSecret(ciphertext: string): string {
    if (!ciphertext.startsWith('enc:v1:')) {
      throw new Error('Invalid encrypted secret format');
    }
    const parts = ciphertext.split(':');
    if (parts.length !== 5) {
      throw new Error('Malformed encrypted secret');
    }
    const iv = Buffer.from(parts[2], 'hex');
    const tag = Buffer.from(parts[3], 'hex');
    const payload = Buffer.from(parts[4], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.masterKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(payload), decipher.final()]).toString('utf8');
  }

  hashPasscode(passcode: string): string {
    return bcrypt.hashSync(passcode, 10);
  }

  verifyPasscode(passcode: string, hash: string): boolean {
    return bcrypt.compareSync(passcode, hash);
  }

  async signSessionToken(sessionEpoch: string): Promise<string> {
    const secret = new Uint8Array(
      crypto.createHmac('sha256', this.masterKey).update(`jwt:${sessionEpoch}`).digest(),
    );
    return new SignJWT({ sub: 'owner', epoch: sessionEpoch })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('30d')
      .sign(secret);
  }

  async verifySessionToken(token: string, sessionEpoch: string): Promise<boolean> {
    try {
      const secret = new Uint8Array(
        crypto.createHmac('sha256', this.masterKey).update(`jwt:${sessionEpoch}`).digest(),
      );
      const { payload } = await jwtVerify(token, secret);
      return payload.sub === 'owner' && payload.epoch === sessionEpoch;
    } catch {
      return false;
    }
  }
}

export function maskApiKey(raw: string | null | undefined): string | null {
  if (!raw || raw.trim().length === 0) return null;
  const s = raw.trim();
  if (s.length <= 7) return '***';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}
