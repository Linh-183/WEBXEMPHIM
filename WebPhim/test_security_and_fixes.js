const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
    isPastShowtime,
    calculateSeatsPrice,
    calculateCombosTotal,
    computeVoucherDiscount,
    validatePasswordStrength
} = require('./tien-ich/dat-ve');

// 1. Test isPastShowtime
const fixedNow = new Date(2026, 10, 29, 14, 30, 0, 0); // 2026-11-29 14:30
assert.strictEqual(isPastShowtime('2026-11-28', '20:00', fixedNow).isPast, true);
assert.strictEqual(isPastShowtime('2026-11-29', '14:00', fixedNow).isPast, true);
assert.strictEqual(isPastShowtime('2026-11-29', '14:30', fixedNow).isPast, true);
assert.strictEqual(isPastShowtime('2026-11-29', '15:00', fixedNow).isPast, false);
assert.strictEqual(isPastShowtime('2026-11-30', '09:00', fixedNow).isPast, false);

// 2. Test calculateSeatsPrice
const seatCfg = { rows: 6, priceStandard: 75000, priceVIP: 95000, priceCouple: 170000 };
assert.strictEqual(calculateSeatsPrice(['A1', 'D2', 'F1-F2'], seatCfg), 75000 + 95000 + 170000);

// 3. Test calculateCombosTotal
const combos = [
    { name: 'Combo Solo', price: 79000 },
    { name: 'Combo Couple', price: 129000 }
];
assert.strictEqual(
    calculateCombosTotal('Combo Solo (Ngọt) x2, Combo Couple (Phô mai) x1', combos),
    79000 * 2 + 129000
);
assert.strictEqual(calculateCombosTotal('', combos), 0);

// 4. Test computeVoucherDiscount
assert.strictEqual(computeVoucherDiscount({ discountType: 'fixed', discountValue: 50000 }, 100000), 50000);
assert.strictEqual(computeVoucherDiscount({ discountType: 'fixed', discountValue: 200000 }, 100000), 100000);
assert.strictEqual(computeVoucherDiscount({ discountType: 'percentage', discountValue: 20, maxDiscountValue: 30000 }, 200000), 30000);

// 5. Security & architecture regression checks on route files
const khachHangCode = fs.readFileSync(path.join(__dirname, 'dieu-huong', 'khach-hang.js'), 'utf8');
assert(!khachHangCode.includes('resetLink:'), 'POST /quen-mat-khau must never expose resetLink in response');
assert(!khachHangCode.includes('clientDiscount'), 'Payment route must not accept client-computed discount');
assert(!khachHangCode.includes('userEmail:'), 'Ticket queries must use user field, not non-existent userEmail');
assert(khachHangCode.includes('processing: { $ne: true }'), 'Payment route must atomically lock SeatLock with processing flag before saving Ticket');
assert(khachHangCode.includes('saveErr.code === 11000'), 'Payment route must handle E11000 duplicate seat error from Ticket unique index');
assert(khachHangCode.includes("router.post('/api/huy-giu-ghe', checkLogin"), '/api/huy-giu-ghe must require login');
assert(!khachHangCode.includes("router.post('/api/khoa-ghe'"), 'Dead/racy /api/khoa-ghe route must be removed');
assert(khachHangCode.includes('$lt: [\'$claimedQuantity\', \'$totalQuantity\']'), 'FlashSale claim must be atomic');
assert(khachHangCode.includes('diemTichLuy: { $gte: cost }'), 'Points redemption must be atomic');

const ticketModelCode = fs.readFileSync(path.join(__dirname, 'models', 'Ticket.js'), 'utf8');
assert(ticketModelCode.includes('partialFilterExpression'), 'Ticket model must enforce unique seat per showtime');

const quanTriCode = fs.readFileSync(path.join(__dirname, 'dieu-huong', 'quan-tri.js'), 'utf8');
assert(quanTriCode.includes('Ticket.aggregate('), 'Admin dashboard must aggregate in MongoDB');
assert(quanTriCode.includes('clearFlashSaleCache'), 'Admin voucher/flash-sale mutations must clear cache');

const serverCode = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
assert(serverCode.includes('MongoSessionStore'), 'Server must persist sessions in MongoDB');
assert(serverCode.includes("app.set('trust proxy', 1)"), 'Server must trust proxy for Render HTTPS');

const trangChuCode = fs.readFileSync(path.join(__dirname, 'views', 'trangchu.ejs'), 'utf8');
assert(trangChuCode.includes('id="movieDetailModal"'), 'trangchu.ejs must include movieDetailModal');
assert(trangChuCode.includes('openMovieDetailModal'), 'trangchu.ejs must wire poster click to openMovieDetailModal');

const trangPhimCode = fs.readFileSync(path.join(__dirname, 'views', 'trangdanhsachphim.ejs'), 'utf8');
assert(trangPhimCode.includes('Chi Tiết Phim'), 'trangdanhsachphim.ejs must show Chi Tiết Phim button');

assert.strictEqual(validatePasswordStrength('123456').valid, false);
assert.strictEqual(validatePasswordStrength('12345678').valid, false);
assert.strictEqual(validatePasswordStrength('abcdefg1').valid, false);
assert.strictEqual(validatePasswordStrength('CineGo2026').valid, true);

console.log('ALL SECURITY & LOGIC TESTS PASSED!');
