// File: tien-ich/dat-ve.js

function isPastShowtime(showDate, showTime, now = new Date()) {
    const todayZero = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    let bookingDate = null;
    if (showDate && typeof showDate === 'string' && showDate.includes('-')) {
        const [bYear, bMonth, bDay] = showDate.split('-').map(Number);
        if (bYear && bMonth && bDay) {
            bookingDate = new Date(bYear, bMonth - 1, bDay, 0, 0, 0, 0);
        }
    }
    if (!bookingDate) {
        bookingDate = new Date(showDate);
        bookingDate.setHours(0, 0, 0, 0);
    }

    if (bookingDate < todayZero) {
        return { isPast: true, reason: 'date' };
    }
    if (bookingDate.getTime() === todayZero.getTime() && showTime) {
        const [shHour, shMin] = String(showTime).split(':').map(Number);
        const showtimeMoment = new Date(now.getFullYear(), now.getMonth(), now.getDate(), shHour || 0, shMin || 0, 0, 0);
        if (now >= showtimeMoment) {
            return { isPast: true, reason: 'time' };
        }
    }
    return { isPast: false, reason: null };
}

function calculateSeatsPrice(seatList, seatCfg) {
    const cfgStd = seatCfg?.priceStandard || 75000;
    const cfgVIP = seatCfg?.priceVIP || 95000;
    const cfgCouple = seatCfg?.priceCouple || 170000;
    const totalRows = seatCfg?.rows || 6;
    const lastRowChar = String.fromCharCode(65 + totalRows - 1);
    const vipStartRowIdx = Math.max(1, Math.floor(totalRows * 0.45));

    let total = 0;
    (seatList || []).forEach(code => {
        const upper = String(code).toUpperCase();
        const rowChar = upper.charAt(0);
        const rowIdx = rowChar.charCodeAt(0) - 65;
        if (upper.includes('-') || rowChar === lastRowChar) {
            total += cfgCouple;
        } else if (rowIdx >= vipStartRowIdx && rowIdx < totalRows - 1) {
            total += cfgVIP;
        } else {
            total += cfgStd;
        }
    });
    return total;
}

function calculateCombosTotal(comboDetails, combosFromDb) {
    if (!comboDetails || typeof comboDetails !== 'string' || !comboDetails.trim()) return 0;
    const priceMap = new Map();
    (combosFromDb || []).forEach(c => {
        if (c && c.name) priceMap.set(String(c.name).trim().toLowerCase(), Number(c.price) || 0);
    });

    let total = 0;
    const parts = comboDetails.split(',').map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
        const match = part.match(/^(.+?)(?:\s*\([^)]*\))?\s*x(\d+)$/i);
        const name = (match ? match[1] : part).trim().toLowerCase();
        const qty = match ? Math.max(1, parseInt(match[2], 10) || 1) : 1;
        const unitPrice = priceMap.get(name);
        if (unitPrice !== undefined) {
            total += unitPrice * qty;
        }
    }
    return total;
}

function computeVoucherDiscount(voucher, baseTotal, seatTotal) {
    if (!voucher || baseTotal <= 0) return 0;

    const isFlash = Boolean(
        voucher.isFlashSale ||
        voucher.code === 'FLASH19K' ||
        (typeof voucher.code === 'string' && voucher.code.toUpperCase().startsWith('FLASH'))
    );

    if (isFlash) {
        const sTotal = typeof seatTotal === 'number' && seatTotal > 0 ? seatTotal : baseTotal;
        const targetPrice = Number(voucher.salePrice) || 19000;
        if (sTotal > targetPrice) {
            return Math.min(sTotal - targetPrice, baseTotal);
        }
        return 0;
    }

    let discount = 0;
    if (voucher.discountType === 'fixed') {
        discount = Number(voucher.discountValue) || 0;
    } else if (voucher.discountType === 'percentage') {
        discount = Math.round((baseTotal * (Number(voucher.discountValue) || 0)) / 100);
        if (voucher.maxDiscountValue > 0 && discount > voucher.maxDiscountValue) {
            discount = voucher.maxDiscountValue;
        }
    }
    return Math.min(Math.max(0, discount), baseTotal);
}

function validatePasswordStrength(password) {
    if (!password || typeof password !== 'string' || password.length < 8) {
        return { valid: false, message: 'Mật khẩu phải có tối thiểu 8 ký tự.' };
    }
    if (!/[A-Z]/.test(password) || !/[a-z]/.test(password) || !/[0-9]/.test(password)) {
        return { valid: false, message: 'Mật khẩu phải gồm ít nhất 1 chữ hoa, 1 chữ thường và 1 chữ số.' };
    }
    const lower = password.toLowerCase();
    if (['12345678', '123456789', 'password', 'qwerty123', 'admin123'].includes(lower)) {
        return { valid: false, message: 'Mật khẩu quá phổ biến, vui lòng chọn mật khẩu mạnh hơn.' };
    }
    return { valid: true, message: null };
}

module.exports = {
    isPastShowtime,
    calculateSeatsPrice,
    calculateCombosTotal,
    computeVoucherDiscount,
    validatePasswordStrength
};
