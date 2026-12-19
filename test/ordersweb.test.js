import test from 'node:test';
import assert from 'node:assert/strict';
import { orderRow, orderSource } from '../lib/ordersweb.js';
import { formatBitoOrder } from '../lib/bito-orders.js';

test('orderSource: Yandex, sayt, bot, BITO', () => {
  assert.deepEqual(orderSource('Yandex Retail #261219-52771646\nPayment: type=CARD, itemsCost=56250'), { src: 'yandex', ext: '261219-52771646', pay: 'Karta', delivery: '' });
  const s = orderSource("Sayt buyurtmasi #1079. Olib ketadi. To'lov: Naqd pul (yetkazganda). BONUS SAYTDA BAND: 9000 so'm");
  assert.equal(s.src, 'site');
  assert.equal(s.ext, '1079');
  assert.equal(s.delivery, "O'zi olib ketadi");
  assert.equal(s.pay, 'Naqd pul (yetkazganda)');
  assert.equal(orderSource("Telegram bot #A12: o'zi olib ketadi").src, 'bot');
  assert.equal(orderSource('').src, 'bito');
});

test('orderRow: mahsulot, soat, telefon; «Client» nomi yashiriladi', () => {
  const row = { _id: 'x1', number: '1094', date: '2026-12-19T14:34:01.802Z', state: 'new', note: 'Yandex Retail #261219-1\nPayment: type=CARD', total_to_pay: 56250, customer: { name: 'Client', phone_number: '+998934920509' } };
  const full = { ...row, dynamic_state: { name: 'Yangi' }, products: [{ name: 'Nestcafe bakal', amount: 3, price: 18750, total_price: 56250 }] };
  const o = orderRow(row, full);
  assert.equal(o.src, 'yandex');
  assert.equal(o.phone, '+998934920509');
  assert.equal(o.customer, '');
  assert.equal(o.at, Date.parse('2026-12-19T14:34:01.802Z'));
  assert.deepEqual(o.items, [{ name: 'Nestcafe bakal', qty: 3, price: 18750, sum: 56250, img: '' }]);
});

test('Telegram xabarida buyurtma manbasi', () => {
  const t = formatBitoOrder({ _id: 'o1', note: 'Yandex Retail #261219-1\nPayment: type=CARD', customer: { name: 'Client', phone_number: '+998901112233' } });
  assert.match(t, /Qayerdan: <b>🟡 Yandex<\/b> #261219-1 · 💳 Karta/);
});
