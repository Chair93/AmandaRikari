import { describe, it, expect, vi } from 'vitest';

// tools.ts importa o Prisma; o parser de datas não precisa dele.
vi.mock('../db.js', () => ({ prisma: {} }));
const { parseData } = await import('./tools.js');

describe('parseData', () => {
  it('aceita DD/MM/AAAA e AAAA-MM-DD', () => {
    expect(parseData('05/03/1990')).toBe('1990-03-05');
    expect(parseData('5/3/1990')).toBe('1990-03-05');
    expect(parseData('1990-03-05')).toBe('1990-03-05');
    expect(parseData('05/03/90')).toBe('1990-03-05');
  });
  it('recusa datas impossíveis ou sem ano', () => {
    expect(parseData('31/02/1990')).toBeNull();
    expect(parseData('05/03')).toBeNull();
    expect(parseData('ontem')).toBeNull();
  });
});
