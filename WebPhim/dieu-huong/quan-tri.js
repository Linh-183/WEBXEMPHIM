// File: dieu-huong/quan-tri.js
const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const Movie = require('../models/Movie');
const User = require('../models/User'); 
const Ticket = require('../models/Ticket'); 
const FoodOrder = require('../models/FoodOrder'); 
const Voucher = require('../models/Voucher');
const FoodCombo = require('../models/FoodCombo');
const Cinema = require('../models/Cinema');
const FlashSale = require('../models/FlashSale');
const SeatConfig = require('../models/SeatConfig');
const { calculateSeatsPrice } = require('../tien-ich/dat-ve');

// Helper chuẩn hóa giờ chiếu: Luôn bảo đảm định dạng HH:mm có dấu : ở giữa (VD: 21 giờ -> 21:00, 21h -> 21:00, 21 -> 21:00)
function normalizeTimeSlot(t) {
    if (!t) return null;
    let s = (t || '').toString().trim().toLowerCase();
    if (!s) return null;
    s = s.replace(/giờ|gio/g, 'h').replace(/\s+/g, '');
    let m = s.match(/^(\d{1,2})[h:.](\d{1,2})$/);
    if (m) {
        let h = parseInt(m[1], 10);
        let min = parseInt(m[2], 10);
        if (h <= 23 && min <= 59) {
            return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
        }
    }
    m = s.match(/^(\d{1,2})h?$/);
    if (m) {
        let h = parseInt(m[1], 10);
        if (h <= 23) {
            return String(h).padStart(2, '0') + ':00';
        }
    }
    if (/^\d{3,4}$/.test(s)) {
        const padded = s.padStart(4, '0');
        const h = parseInt(padded.slice(0, 2), 10);
        const min = parseInt(padded.slice(2), 10);
        if (h <= 23 && min <= 59) {
            return String(h).padStart(2, '0') + ':' + String(min).padStart(2, '0');
        }
    }
    return t.trim();
}

// Helper tính toán doanh thu thực thu của đơn vé (theo totalPrice sau giảm giá, giữ nguyên 0đ nếu miễn phí)
function getTicketRevenue(t) {
    if (!t) return 0;
    if (t.totalPrice !== undefined && t.totalPrice !== null && !isNaN(Number(t.totalPrice))) {
        return Math.max(0, Number(t.totalPrice));
    }
    return calculateSeatsPrice(t.seats) + (Number(t.comboTotal) || 0);
}

function getTodayVnYmd() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' });
}

function parseVnDateRange(filter, fromDate, toDate) {
    const todayYmd = getTodayVnYmd();
    const cleanFrom = /^\d{4}-\d{2}-\d{2}$/.test(fromDate || '') ? fromDate : '';
    const cleanTo = /^\d{4}-\d{2}-\d{2}$/.test(toDate || '') ? toDate : '';
    if (cleanFrom || cleanTo) {
        const effFrom = cleanFrom || cleanTo;
        const effTo = cleanTo || cleanFrom;
        const start = new Date(`${effFrom}T00:00:00.000+07:00`);
        const end = new Date(`${effTo}T23:59:59.999+07:00`);
        return { start, end, fromDate: effFrom, toDate: effTo, todayYmd, filter: 'custom', isFiltered: true };
    }
    const [y, m, d] = todayYmd.split('-').map(Number);
    if (filter === 'today') {
        return {
            start: new Date(`${todayYmd}T00:00:00.000+07:00`),
            end: new Date(`${todayYmd}T23:59:59.999+07:00`),
            fromDate: todayYmd,
            toDate: todayYmd,
            todayYmd,
            filter: 'today',
            isFiltered: true
        };
    }
    if (filter === '7days') {
        const startDt = new Date(Date.UTC(y, m - 1, d - 6));
        const from7 = startDt.toISOString().slice(0, 10);
        return {
            start: new Date(`${from7}T00:00:00.000+07:00`),
            end: new Date(`${todayYmd}T23:59:59.999+07:00`),
            fromDate: from7,
            toDate: todayYmd,
            todayYmd,
            filter: '7days',
            isFiltered: true
        };
    }
    if (filter === 'month') {
        const monthStart = `${y}-${String(m).padStart(2, '0')}-01`;
        return {
            start: new Date(`${monthStart}T00:00:00.000+07:00`),
            end: new Date(`${todayYmd}T23:59:59.999+07:00`),
            fromDate: monthStart,
            toDate: todayYmd,
            todayYmd,
            filter: 'month',
            isFiltered: true
        };
    }
    return { start: null, end: null, fromDate: '', toDate: '', todayYmd, filter: 'all', isFiltered: false };
}

router.get('/', async (req, res) => {
    try {
        const range = parseVnDateRange(req.query.filter || 'all', req.query.fromDate, req.query.toDate);
        const now = new Date();
        const { start, end, fromDate, toDate, todayYmd, filter, isFiltered } = range;

        // 1. TỔNG SỐ PHIM
        const totalMovies = await Movie.countDocuments();

        // 2. TÍNH TOÁN NGƯỜI DÙNG MỚI
        const userQuery = { vaiTro: 'user' };
        if (isFiltered) userQuery.createdAt = { $gte: start, $lte: end };
        const newUsersCount = await User.countDocuments(userQuery);

        // 3. TÍNH DOANH THU, VÉ BÁN, TOP PHIM & TỶ TRỌNG RẠP BẰNG AGGREGATION TRONG MONGODB
        const dateMatch = isFiltered ? { createdAt: { $gte: start, $lte: end } } : {};
        const sevenDaysAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 0, 0, 0, 0);

        const [summaryAgg, foodSummaryAgg, topMoviesAgg, cinemaAgg, sevenDayAgg] = await Promise.all([
            Ticket.aggregate([
                { $match: dateMatch },
                { $group: { _id: null, totalTickets: { $sum: { $size: { $ifNull: ['$seats', []] } } }, revenue: { $sum: { $ifNull: ['$totalPrice', 0] } } } }
            ]),
            FoodOrder.aggregate([
                { $match: dateMatch },
                { $group: { _id: null, revenue: { $sum: { $ifNull: ['$totalPrice', 0] } } } }
            ]),
            Ticket.aggregate([
                { $match: { ...dateMatch, movie: { $ne: null } } },
                { $group: { _id: '$movie', totalSold: { $sum: { $size: { $ifNull: ['$seats', []] } } } } },
                { $sort: { totalSold: -1 } },
                { $limit: 5 }
            ]),
            Ticket.aggregate([
                { $match: dateMatch },
                { $group: { _id: { $toLower: { $ifNull: ['$cinema', ''] } }, rev: { $sum: { $ifNull: ['$totalPrice', 0] } } } }
            ]),
            Ticket.aggregate([
                { $match: { createdAt: { $gte: sevenDaysAgo } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Ho_Chi_Minh' } },
                        rev: { $sum: { $ifNull: ['$totalPrice', 0] } },
                        seats: { $sum: { $size: { $ifNull: ['$seats', []] } } }
                    }
                }
            ])
        ]);

        const totalTickets = summaryAgg[0]?.totalTickets || 0;
        const revenueNumber = (summaryAgg[0]?.revenue || 0) + (foodSummaryAgg[0]?.revenue || 0);

        // 4. TOP PHIM BÁN CHẠY
        const topMovieIds = topMoviesAgg.map(x => x._id);
        const foundMovies = await Movie.find({ _id: { $in: topMovieIds } }).select('title posterUrl genre').lean();
        const movieMap = new Map(foundMovies.map(m => [m._id.toString(), m]));
        const topMovies = topMoviesAgg
            .map(entry => {
                const m = movieMap.get(String(entry._id));
                return m ? { title: m.title, posterUrl: m.posterUrl, genre: m.genre, totalSold: entry.totalSold } : null;
            })
            .filter(Boolean);

        // 5. DỮ LIỆU BIỂU ĐỒ 7 NGÀY GẦN NHẤT
        const sevenDayMap = new Map(sevenDayAgg.map(d => [d._id, d]));
        const chartLabels = [];
        const chartRevenueData = [];
        const chartTicketsData = [];
        for (let i = 6; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
            const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            chartLabels.push(`${d.getDate()}/${d.getMonth() + 1}`);
            const stat = sevenDayMap.get(ymd);
            chartRevenueData.push(Number((((stat?.rev) || 0) / 1000000).toFixed(2)));
            chartTicketsData.push(stat?.seats || 0);
        }

        // 6. TỶ TRỌNG DOANH THU 3 CỤM RẠP
        let cgvRev = 0, starlightRev = 0, dcineRev = 0;
        cinemaAgg.forEach(c => {
            const name = c._id || '';
            if (name.includes('starlight')) starlightRev += c.rev;
            else if (name.includes('dcine') || name.includes('d-cine')) dcineRev += c.rev;
            else cgvRev += c.rev;
        });

        const totalCinemaRev = cgvRev + starlightRev + dcineRev;
        let cinemaShare = { cgv: 0, starlight: 0, dcine: 0 };
        if (totalCinemaRev > 0) {
            cinemaShare.cgv = Math.round((cgvRev / totalCinemaRev) * 100);
            cinemaShare.starlight = Math.round((starlightRev / totalCinemaRev) * 100);
            cinemaShare.dcine = 100 - cinemaShare.cgv - cinemaShare.starlight;
        }

        // 7. GIAO DỊCH MỚI NHẤT & THỐNG KÊ F&B / TỒN KHO
        const [recentTickets, allCombos, comboTickets, comboFoodOrders] = await Promise.all([
            Ticket.find().sort({ _id: -1 }).limit(6).populate('movie', 'title').populate('user', 'hoTen').lean(),
            FoodCombo.find().sort({ stock: 1 }).lean(),
            Ticket.find({ ...dateMatch, comboDetails: { $ne: '' } }).select('comboDetails').lean(),
            FoodOrder.find(dateMatch).select('comboDetails').lean()
        ]);

        const comboSoldMap = {};
        [...comboTickets, ...comboFoodOrders].forEach(ord => {
            const det = String(ord.comboDetails || '');
            allCombos.forEach(c => {
                const escaped = c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const m = det.match(new RegExp(`${escaped}(?:\\s*\\([^)]*\\))?\\s*x(\\d+)`, 'i'));
                if (m && Number(m[1]) > 0) {
                    comboSoldMap[c.name] = (comboSoldMap[c.name] || 0) + Number(m[1]);
                }
            });
        });
        const topCombos = Object.entries(comboSoldMap)
            .map(([name, qty]) => ({ name, qty }))
            .sort((a, b) => b.qty - a.qty)
            .slice(0, 5);
        const lowStockCombos = allCombos.filter(c => (Number(c.stock) || 0) <= 20).slice(0, 5);

        // Truyền toàn bộ sang EJS
        res.render('admin-dashboard', { 
            user: req.session.user, 
            stats: { 
                totalMovies, 
                totalTickets, 
                revenue: revenueNumber, 
                newUsers: newUsersCount 
            }, 
            topMovies,
            recentTickets,
            topCombos,
            lowStockCombos,
            chartLabels,
            chartRevenueData,
            chartTicketsData,
            cinemaShare,
            currentFilter: filter,
            fromDate,
            toDate,
            todayYmd
        });

    } catch (error) { 
        console.error("Lỗi Dashboard: ", error);
        res.status(500).send("Lỗi trang admin"); 
    }
});

router.get('/nguoi-dung', async (req, res) => {
    try { res.render('admin-quanlynguoidung', { users: await User.find().sort({ _id: -1 }) }); } catch (error) { res.status(500).send("Lỗi tải danh sách người dùng"); }
});

router.post('/nguoi-dung/xoa/:id', async (req, res) => {
    try { 
        await User.findByIdAndDelete(req.params.id); 
        res.redirect('/admin/nguoi-dung?success=' + encodeURIComponent('Đã xóa người dùng khỏi hệ thống thành công!')); 
    } catch (error) { 
        res.redirect('/admin/nguoi-dung?error=' + encodeURIComponent('Lỗi xóa người dùng: ' + error.message)); 
    }
});

async function getCinemaRoomsMap() {
    const defaultRooms = ['Phòng 1', 'Phòng 2', 'Phòng 3', 'Phòng 4', 'Phòng 5', 'Phòng 6'];
    const map = {
        'CGV Kim Cúc Plaza': [...defaultRooms],
        'Starlight Nguyễn Kim': [...defaultRooms],
        'DCine Quy Nhơn': [...defaultRooms]
    };
    const docs = await Cinema.find().lean();
    docs.forEach(c => {
        if (c.name && Array.isArray(c.rooms) && c.rooms.length > 0) {
            map[c.name] = c.rooms.map(r => r.name).filter(Boolean);
        }
    });
    return map;
}

router.get('/phim', async (req, res) => {
    try { 
        const cinemaRoomsMap = await getCinemaRoomsMap();
        res.render('admin-quanlyphim', { 
            movies: await Movie.find().sort({ createdAt: -1 }),
            cinemaRoomsMap,
            action: req.query.action || req.query.tab || null,
            success: req.query.success || null,
            error: req.query.error || null
        }); 
    } catch (error) { res.status(500).send("Lỗi tải trang quản lý phim"); }
});

router.get('/phim/them', (req, res) => res.redirect('/admin/phim?action=them'));

router.post('/phim/them', async (req, res) => {
    try {
        const { title, genre, duration, director, releaseDate, posterUrl, trailerUrl, ageRating, status, description, cinema, room, show_date, show_times, price, originalPrice } = req.body;
        if (!title || !title.trim()) {
            return res.redirect('/admin/phim?action=them&error=' + encodeURIComponent('Vui lòng nhập tên phim!'));
        }

        let formattedShowtimes = [];
        if (Array.isArray(show_date)) {
            for (let i = 0; i < show_date.length; i++) {
                const cVal = Array.isArray(cinema) ? (cinema[i] || 'CGV Kim Cúc Plaza') : (cinema || 'CGV Kim Cúc Plaza');
                const rVal = Array.isArray(room) ? (room[i] || 'Phòng 1 (IMAX)') : (room || 'Phòng 1 (IMAX)');
                if (show_date[i] && show_times && show_times[i]) {
                    const timesParsed = show_times[i].split(',').map(normalizeTimeSlot).filter(Boolean);
                    if (timesParsed.length > 0) {
                        formattedShowtimes.push({
                            cinema: cVal,
                            room: rVal,
                            date: show_date[i],
                            times: timesParsed
                        });
                    }
                }
            }
        } else if (show_date && show_times) {
            const timesParsed = show_times.split(',').map(normalizeTimeSlot).filter(Boolean);
            if (timesParsed.length > 0) {
                formattedShowtimes.push({
                    cinema: cinema || 'CGV Kim Cúc Plaza',
                    room: room || 'Phòng 1 (IMAX)',
                    date: show_date,
                    times: timesParsed
                });
            }
        }

        const safeReleaseDate = (releaseDate && !isNaN(new Date(releaseDate).getTime())) ? new Date(releaseDate) : new Date();
        const safeDuration = Number(duration) || 120;
        const safePrice = Number(price) > 0 ? Number(price) : 75000;
        const safeOriginalPrice = Number(originalPrice) > 0 ? Number(originalPrice) : 95000;
        const safeFormat = ({ '2D': '2D Standard', '3D': '3D Standard', 'IMAX': 'IMAX Laser' }[req.body.format] || req.body.format);
        const normalizedFormat = ['2D Standard', 'IMAX Laser', '3D Standard'].includes(safeFormat) ? safeFormat : '2D Standard';

        await new Movie({ 
            title: title.trim(), 
            genre: genre ? genre.trim() : 'Điện ảnh', 
            duration: safeDuration, 
            director: director ? director.trim() : '', 
            releaseDate: safeReleaseDate, 
            posterUrl: posterUrl ? posterUrl.trim() : 'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?auto=format&fit=crop&w=400&q=80', 
            trailerUrl: trailerUrl ? trailerUrl.trim() : '', 
            ageRating: ageRating || 'T16', 
            price: safePrice,
            originalPrice: safeOriginalPrice,
            format: normalizedFormat,
            status: status || 'DangChieu', 
            description: description ? description.trim() : '', 
            showtimes: formattedShowtimes 
        }).save();

        res.redirect('/admin/phim?success=' + encodeURIComponent(`Đã thêm phim "${title.trim()}" vào hệ thống thành công!`));
    } catch (error) { 
        console.error("Lỗi thêm phim:", error);
        res.redirect('/admin/phim?action=them&error=' + encodeURIComponent('Lỗi thêm phim: ' + error.message)); 
    }
});

router.get('/phim/sua/:id', async (req, res) => {
    try {
        const cinemaRoomsMap = await getCinemaRoomsMap();
        res.render('admin-suaphim', { phim: await Movie.findById(req.params.id), cinemaRoomsMap });
    } catch (error) { res.status(500).send("Lỗi tải trang sửa phim"); }
});

router.post('/phim/sua/:id', async (req, res) => {
    try {
        const idPhim = req.params.id;
        const { title, description, posterUrl, trailerUrl, ageRating, duration, genre, director, status, releaseDate, price, originalPrice } = req.body;
        
        const showDates = req.body.show_date || [];
        const showTimesRaw = req.body.show_times || [];
        const cinemas = req.body.cinema || [];
        const rooms = req.body.room || [];

        const showtimes = [];
        
        if (Array.isArray(showDates)) {
            for (let i = 0; i < showDates.length; i++) {
                if (showDates[i]) { 
                    const timesArray = showTimesRaw[i] ? showTimesRaw[i].split(',').map(normalizeTimeSlot).filter(Boolean) : [];
                    const cVal = Array.isArray(cinemas) ? (cinemas[i] || 'Starlight Nguyễn Kim') : (cinemas || 'Starlight Nguyễn Kim');
                    const rVal = Array.isArray(rooms) ? (rooms[i] || 'Phòng 1 (IMAX)') : (rooms || 'Phòng 1 (IMAX)');
                    if (timesArray.length > 0) {
                        showtimes.push({ 
                            date: showDates[i], 
                            times: timesArray,
                            cinema: cVal,
                            room: rVal
                        });
                    }
                }
            }
        } else if (showDates) {
            const timesArray = showTimesRaw ? showTimesRaw.split(',').map(normalizeTimeSlot).filter(Boolean) : [];
            const cVal = Array.isArray(cinemas) ? (cinemas[0] || 'Starlight Nguyễn Kim') : (cinemas || 'Starlight Nguyễn Kim');
            const rVal = Array.isArray(rooms) ? (rooms[0] || 'Phòng 1 (IMAX)') : (rooms || 'Phòng 1 (IMAX)');
            if (timesArray.length > 0) {
                showtimes.push({ 
                    date: showDates, 
                    times: timesArray,
                    cinema: cVal,
                    room: rVal
                });
            }
        }

        const safePrice = Number(price) > 0 ? Number(price) : 75000;
        const safeOriginalPrice = Number(originalPrice) > 0 ? Number(originalPrice) : 95000;
        const safeFormat = ({ '2D': '2D Standard', '3D': '3D Standard', 'IMAX': 'IMAX Laser' }[req.body.format] || req.body.format);
        const normalizedFormat = ['2D Standard', 'IMAX Laser', '3D Standard'].includes(safeFormat) ? safeFormat : '2D Standard';

        await Movie.findByIdAndUpdate(idPhim, {
            title, 
            description, 
            posterUrl, 
            trailerUrl: trailerUrl ? trailerUrl.trim() : '',
            ageRating, 
            price: safePrice,
            originalPrice: safeOriginalPrice,
            format: normalizedFormat,
            duration: Number(duration) || 0, 
            genre, 
            director, 
            status, 
            releaseDate: releaseDate ? new Date(releaseDate) : null, 
            showtimes
        }, { runValidators: true });

        res.redirect('/admin/phim?success=' + encodeURIComponent(`Đã cập nhật thông tin tác phẩm "${title}" thành công!`)); 
    } catch (error) { 
        res.redirect('/admin/phim?error=' + encodeURIComponent(`Chi tiết lỗi kỹ thuật: ${error.message}`)); 
    }
});

router.post('/phim/xoa/:id', async (req, res) => {
    try { 
        await Movie.findByIdAndDelete(req.params.id); 
        res.redirect('/admin/phim?success=' + encodeURIComponent('Đã xóa phim khỏi danh mục hệ thống thành công!')); 
    } catch (error) { 
        res.redirect('/admin/phim?error=' + encodeURIComponent('Lỗi xóa phim: ' + error.message)); 
    }
});

router.get('/quan-ly-rap', (req, res) => res.redirect('/admin/so-do-ghe'));

router.get('/khuyen-mai', async (req, res, next) => {
    try { 
        const tab = req.query.tab || 'voucher';
        // Chỉ lấy những voucher do Admin trực tiếp quản lý/phát hành, không lấy các mã sinh ngẫu nhiên từ đổi điểm thưởng
        const vouchers = await Voucher.find({ isReward: { $ne: true } }).sort({ createdAt: -1 });
        const flashSales = await FlashSale.find().populate('movie').sort({ createdAt: -1 });
        const movies = await Movie.find().select('title posterUrl').sort({ title: 1 });
        res.render('admin-khuyenmai', { user: req.session.user, vouchers, flashSales, movies, tab }); 
    } catch (error) { next(error); }
});

router.post('/vouchers/add', async (req, res) => {
    try {
        const { code, discountValue, minOrderValue, maxDiscountValue, title, description, discountType, expiryDate, imageUrl, applicableTo, isFlashSale, flashStartTime, flashEndTime, maxQuantity } = req.body;
        let val = discountType === 'fixed' ? Number(discountValue) * 1000 : Number(discountValue);
        let min = Number(minOrderValue) * 1000, max = Number(maxDiscountValue) * 1000;
        
        const isFlash = (isFlashSale === 'true' || isFlashSale === true || req.body.voucherType === 'flashsale');
        const fStart = flashStartTime ? new Date(flashStartTime) : null;
        const fEnd = flashEndTime ? new Date(flashEndTime) : null;
        const limitQty = Number(maxQuantity) > 0 ? Number(maxQuantity) : 50;

        await Voucher.create({ 
            code: code.toUpperCase(), 
            discountValue: val, 
            minOrderValue: min, 
            maxDiscountValue: max, 
            title, 
            description, 
            discountType, 
            imageUrl, 
            expiryDate: expiryDate ? new Date(expiryDate) : (fEnd || null),
            applicableTo: applicableTo || 'all',
            isFlashSale: isFlash,
            flashStartTime: fStart,
            flashEndTime: fEnd,
            maxQuantity: limitQty,
            claimedQuantity: 0
        });
        req.app.locals.clearFlashSaleCache?.();
        res.redirect('/admin/khuyen-mai?tab=voucher&success=' + encodeURIComponent(`Đã tạo mã voucher "${code.toUpperCase()}" thành công!`));
    } catch (error) { 
        res.redirect('/admin/khuyen-mai?tab=voucher&error=' + encodeURIComponent('Lỗi thêm voucher: ' + error.message)); 
    }
});

router.post('/vouchers/sua/:id', async (req, res) => {
    try {
        const { code, discountValue, minOrderValue, maxDiscountValue, title, description, discountType, expiryDate, imageUrl, applicableTo, isFlashSale, flashStartTime, flashEndTime, maxQuantity } = req.body;
        let val = discountType === 'fixed' ? Number(discountValue) * 1000 : Number(discountValue);
        let min = Number(minOrderValue) * 1000, max = Number(maxDiscountValue) * 1000;
        
        const isFlash = (isFlashSale === 'true' || isFlashSale === true || req.body.voucherType === 'flashsale');
        const fStart = flashStartTime ? new Date(flashStartTime) : null;
        const fEnd = flashEndTime ? new Date(flashEndTime) : null;
        const limitQty = Number(maxQuantity) > 0 ? Number(maxQuantity) : 50;

        await Voucher.findByIdAndUpdate(req.params.id, { 
            code: code.toUpperCase(), 
            discountValue: val, 
            minOrderValue: min, 
            maxDiscountValue: max, 
            title, 
            description, 
            discountType, 
            imageUrl, 
            expiryDate: expiryDate ? new Date(expiryDate) : (fEnd || null),
            applicableTo: applicableTo || 'all',
            isFlashSale: isFlash,
            flashStartTime: fStart,
            flashEndTime: fEnd,
            maxQuantity: limitQty
        });
        req.app.locals.clearFlashSaleCache?.();
        res.redirect('/admin/khuyen-mai?tab=voucher&success=' + encodeURIComponent(`Đã cập nhật thông tin voucher "${code.toUpperCase()}"!`));
    } catch (error) { 
        res.redirect('/admin/khuyen-mai?tab=voucher&error=' + encodeURIComponent('Lỗi cập nhật voucher: ' + error.message)); 
    }
});

router.post('/vouchers/delete/:id', async (req, res) => {
    try { 
        await Voucher.findByIdAndDelete(req.params.id); 
        req.app.locals.clearFlashSaleCache?.();
        res.redirect('/admin/khuyen-mai?tab=voucher&success=' + encodeURIComponent('Đã xóa voucher khỏi hệ thống!')); 
    } catch (error) { 
        res.redirect('/admin/khuyen-mai?tab=voucher&error=' + encodeURIComponent('Lỗi xóa voucher: ' + error.message)); 
    }
});

// [MỚI] QUẢN LÝ CÁC ĐỢT SĂN VÉ FLASH SALE (CHỦ ĐỘNG BẬT/TẮT TẠI ADMIN)
function parseVietnamDateTime(val, fallbackMs) {
    if (!val || !String(val).trim()) return new Date(fallbackMs);
    const s = String(val).trim();
    const hasTz = /(Z|[+-]\d{2}:\d{2})$/i.test(s);
    const parsed = new Date(hasTz ? s : (s.length === 16 ? `${s}:00+07:00` : `${s}+07:00`));
    return Number.isNaN(parsed.getTime()) ? new Date(fallbackMs) : parsed;
}

router.post('/flash-sale/add', async (req, res, next) => {
    try {
        const { title, movieId, cinema, salePrice, originalPrice, startTime, endTime, totalQuantity, voucherCode, description } = req.body;
        await FlashSale.create({
            title: title ? title.trim() : 'Săn Vé Đồng Giá Flash Sale',
            movie: movieId && mongoose.Types.ObjectId.isValid(movieId) ? movieId : null,
            cinema: cinema || 'Tất cả các rạp',
            salePrice: Number(salePrice) || 19000,
            originalPrice: Number(originalPrice) || 95000,
            startTime: parseVietnamDateTime(startTime, Date.now()),
            endTime: parseVietnamDateTime(endTime, Date.now() + 2 * 3600 * 1000),
            totalQuantity: Number(totalQuantity) || 50,
            claimedQuantity: 0,
            voucherCode: (voucherCode ? voucherCode.trim() : 'FLASH19K').toUpperCase(),
            description: description ? description.trim() : '',
            isActive: true
        });
        req.app.locals.clearFlashSaleCache?.();
        res.redirect('/admin/khuyen-mai?tab=flashsale&success=' + encodeURIComponent('Đã tạo chương trình Flash Sale thành công!'));
    } catch (error) { 
        res.redirect('/admin/khuyen-mai?tab=flashsale&error=' + encodeURIComponent('Lỗi tạo Flash Sale: ' + error.message)); 
    }
});

router.post('/flash-sale/toggle/:id', async (req, res, next) => {
    try {
        const fs = await FlashSale.findById(req.params.id);
        if (fs) {
            fs.isActive = !fs.isActive;
            await fs.save();
        }
        req.app.locals.clearFlashSaleCache?.();
        res.redirect('/admin/khuyen-mai?tab=flashsale&success=' + encodeURIComponent('Đã cập nhật trạng thái hoạt động của Flash Sale!'));
    } catch (error) { 
        res.redirect('/admin/khuyen-mai?tab=flashsale&error=' + encodeURIComponent('Lỗi cập nhật Flash Sale: ' + error.message)); 
    }
});

router.post('/flash-sale/delete/:id', async (req, res, next) => {
    try {
        await FlashSale.findByIdAndDelete(req.params.id);
        req.app.locals.clearFlashSaleCache?.();
        res.redirect('/admin/khuyen-mai?tab=flashsale&success=' + encodeURIComponent('Đã xóa chương trình Flash Sale thành công!'));
    } catch (error) { 
        res.redirect('/admin/khuyen-mai?tab=flashsale&error=' + encodeURIComponent('Lỗi xóa Flash Sale: ' + error.message)); 
    }
});

// =========================================================================
// [MỚI - GIAI ĐOẠN 1] KÍCH HOẠT ĐẦY ĐỦ CÁC ROUTE ADMIN CÒN THIẾU
// =========================================================================

// 1. Báo cáo Doanh thu & Hiệu suất rạp (Dữ liệu thời gian thực từ MongoDB)
router.get('/bao-cao', async (req, res) => {
    try {
        const range = parseVnDateRange(req.query.filter || 'all', req.query.fromDate, req.query.toDate);
        const ticketMatch = range.isFiltered ? { createdAt: { $gte: range.start, $lte: range.end } } : {};
        const [movieTickets, foodOrders, movies] = await Promise.all([
            Ticket.find(ticketMatch).populate('movie', 'title').lean(),
            FoodOrder.find(ticketMatch).lean(),
            Movie.find().lean()
        ]);
        const tickets = [
            ...movieTickets,
            ...foodOrders.map(f => ({ ...f, orderType: 'concession', movie: null, seats: [], comboTotal: f.totalPrice || 0 }))
        ];

        const totalRevenue = tickets.reduce((sum, t) => sum + getTicketRevenue(t), 0);
        const totalFnb = tickets.reduce((sum, t) => {
            const rev = getTicketRevenue(t);
            return sum + Math.min(rev, Number(t.comboTotal) || 0);
        }, 0);
        const totalTicketOnly = Math.max(0, totalRevenue - totalFnb);
        const totalSeatsSold = tickets.reduce((sum, t) => sum + (t.seats && Array.isArray(t.seats) ? t.seats.length : 1), 0);
        const aov = tickets.length > 0 ? Math.round(totalRevenue / tickets.length) : 0;
        const avgSeatsPerOrder = tickets.length > 0 ? (totalSeatsSold / tickets.length).toFixed(1) : '0';

        const cinemaNames = ['CGV Kim Cúc Plaza', 'Starlight Nguyễn Kim', 'DCine Quy Nhơn'];
        const cinemaReports = cinemaNames.map(name => {
            let showCount = 0;
            movies.forEach(m => {
                if (m.showtimes && Array.isArray(m.showtimes)) {
                    m.showtimes.forEach(st => {
                        if (st.cinema === name) {
                            showCount += (st.times && Array.isArray(st.times) ? st.times.length : 1);
                        }
                    });
                }
            });

            const list = tickets.filter(t => t.cinema === name);
            const tRevenue = list.reduce((s, t) => s + getTicketRevenue(t), 0);
            const fnbRevenue = list.reduce((s, t) => s + Math.min(getTicketRevenue(t), Number(t.comboTotal) || 0), 0);
            const ticketRevenue = Math.max(0, tRevenue - fnbRevenue);
            const ticketCount = list.reduce((s, t) => s + (t.seats && Array.isArray(t.seats) ? t.seats.length : 1), 0);

            const roomCapacity = showCount > 0 ? showCount * 70 : (ticketCount > 0 ? ticketCount : 70);
            const occupancyRate = (ticketCount > 0 && roomCapacity > 0)
                ? Math.min(100, Math.round((ticketCount / roomCapacity) * 100))
                : 0;

            return {
                name,
                showCount,
                ticketCount,
                occupancyRate,
                ticketRevenue,
                fnbRevenue,
                totalRevenue: tRevenue
            };
        });

        const movieRevMap = new Map();
        tickets.forEach(t => {
            const title = (t.movie && t.movie.title) ? t.movie.title : 'Đơn F&B / Khác';
            const prev = movieRevMap.get(title) || { title, revenue: 0, seats: 0 };
            prev.revenue += getTicketRevenue(t);
            prev.seats += (t.seats && Array.isArray(t.seats) ? t.seats.length : 0);
            movieRevMap.set(title, prev);
        });
        const topMovieRevenues = Array.from(movieRevMap.values())
            .sort((a, b) => b.revenue - a.revenue)
            .slice(0, 5);

        res.render('admin-baocaodoanhthu', {
            user: req.session.user,
            totalRevenue,
            totalFnb,
            totalTicketOnly,
            totalOrders: tickets.length,
            totalSeatsSold,
            aov,
            avgSeatsPerOrder,
            cinemaReports,
            topMovieRevenues,
            currentFilter: range.filter,
            fromDate: range.fromDate,
            toDate: range.toDate,
            todayYmd: range.todayYmd
        });
    } catch (error) {
        console.error("Lỗi Báo Cáo:", error);
        res.status(500).send("Lỗi tải báo cáo doanh thu: " + error.message);
    }
});

// 2. Quản lý Giao dịch & Đơn vé (Dữ liệu thời gian thực từ MongoDB)
router.get('/giao-dich', async (req, res) => {
    try {
        const [movieTickets, foodOrders] = await Promise.all([
            Ticket.find().sort({ _id: -1 }).populate('movie').populate('user').lean(),
            FoodOrder.find().sort({ _id: -1 }).populate('user').lean()
        ]);
        const normalizedFoods = foodOrders.map(f => ({
            ...f,
            orderType: 'concession',
            movie: null,
            showDate: f.pickupDate,
            showTime: 'Fast-Track',
            seats: ['Quầy F&B']
        }));
        const tickets = [...movieTickets, ...normalizedFoods].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        const todayYmd = getTodayVnYmd();
        const customerSet = new Set();
        tickets.forEach(t => {
            customerSet.add(t.bookerName || (t.user && t.user.hoTen) || 'Khách vãng lai');
        });
        const customerNames = Array.from(customerSet).sort((a, b) => a.localeCompare(b, 'vi'));
        res.render('admin-quanlygiaodich', {
            user: req.session.user,
            tickets,
            todayYmd,
            customerNames
        });
    } catch (error) {
        console.error("Lỗi Giao Dịch:", error);
        res.status(500).send("Lỗi tải trang quản lý giao dịch: " + error.message);
    }
});

// Xóa giao dịch / Hủy vé (Cho phép Admin dọn dẹp các đơn vé thử nghiệm hoặc hoàn hủy)
router.post('/giao-dich/xoa/:id', async (req, res) => {
    try {
        const deleted = await Ticket.findByIdAndDelete(req.params.id);
        if (!deleted) {
            await FoodOrder.findByIdAndDelete(req.params.id);
        }
        res.redirect('/admin/giao-dich?success=' + encodeURIComponent('Đã xóa đơn giao dịch thành công!'));
    } catch (error) {
        console.error("Lỗi xóa đơn vé:", error);
        res.redirect('/admin/giao-dich?error=' + encodeURIComponent('Lỗi khi xóa đơn vé: ' + error.message));
    }
});

// 3. Quản lý Lịch chiếu & Chống xung đột (Dữ liệu thời gian thực từ MongoDB)
router.get('/suat-chieu', async (req, res) => {
    try {
        const movies = await Movie.find().lean();
        const showtimesList = [];
        movies.forEach(m => {
            if (m.showtimes && Array.isArray(m.showtimes)) {
                m.showtimes.forEach(st => {
                    const timesArr = Array.isArray(st.times) ? st.times : [st.times].filter(Boolean);
                    if (timesArr.length > 0) {
                        showtimesList.push({
                            movieTitle: m.title,
                            cinema: st.cinema,
                            room: st.room || 'Phòng 1',
                            date: st.date,
                            times: timesArr.join(', '),
                            timesArr,
                            duration: m.duration || 120,
                            hasConflict: false,
                            conflictWith: ''
                        });
                    }
                });
            }
        });

        // Kiểm tra xung đột lịch chiếu thực tế theo (Cụm rạp + Phòng + Ngày), cộng 15 phút dọn phòng
        const toMin = (t) => {
            const [h, min] = String(t).split(':').map(Number);
            return (h || 0) * 60 + (min || 0);
        };
        for (let i = 0; i < showtimesList.length; i++) {
            for (let j = i + 1; j < showtimesList.length; j++) {
                const a = showtimesList[i];
                const b = showtimesList[j];
                if (a.cinema !== b.cinema || a.room !== b.room || a.date !== b.date) continue;
                for (const tA of a.timesArr) {
                    const sA = toMin(tA);
                    const eA = sA + a.duration + 15;
                    for (const tB of b.timesArr) {
                        const sB = toMin(tB);
                        const eB = sB + b.duration + 15;
                        if (sA < eB && sB < eA) {
                            a.hasConflict = true;
                            a.conflictWith = `${b.movieTitle} (${tB})`;
                            b.hasConflict = true;
                            b.conflictWith = `${a.movieTitle} (${tA})`;
                        }
                    }
                }
            }
        }

        res.render('admin-quanlysuatchieu', {
            user: req.session.user,
            movies,
            showtimesList
        });
    } catch (error) {
        console.error("Lỗi Suất Chiếu:", error);
        res.status(500).send("Lỗi tải trang quản lý suất chiếu");
    }
});

// 4. Thiết kế Sơ đồ Ghế & Định Giá Vé Từng Loại Ghế (CRUD MongoDB)
router.get('/so-do-ghe', async (req, res) => {
    try {
        let cinemas = await Cinema.find().lean();
        if (cinemas.length === 0) {
            cinemas = [
                { name: 'CGV Kim Cúc Plaza', location: 'Tầng 3, Kim Cúc Plaza' },
                { name: 'Starlight Nguyễn Kim', location: 'Tầng 4 TTTM Nguyễn Kim, 06 Trần Phú' },
                { name: 'DCine Quy Nhơn', location: 'Ngã ba Đống Đa, P. Thị Nại, TP. Quy Nhơn' }
            ];
        }
        const selectedCinema = req.query.cinema || 'CGV Kim Cúc Plaza';
        let seatConfig = await SeatConfig.findOne({ cinema: selectedCinema }).lean();
        if (!seatConfig) {
            const fallback = await SeatConfig.findOne({ cinema: { $in: ['all', null, undefined] } }).lean();
            const created = await new SeatConfig({
                cinema: selectedCinema,
                rows: fallback?.rows || 6,
                cols: fallback?.cols || 10,
                priceStandard: fallback?.priceStandard || 75000,
                priceVIP: fallback?.priceVIP || 95000,
                priceCouple: fallback?.priceCouple || 170000,
                seatMatrix: fallback?.seatMatrix || {}
            }).save();
            seatConfig = created.toObject();
        }
        const selectedCinemaDoc = cinemas.find(c => c.name === selectedCinema);
        const roomCount = (selectedCinemaDoc && Array.isArray(selectedCinemaDoc.rooms) && selectedCinemaDoc.rooms.length > 0)
            ? selectedCinemaDoc.rooms.length
            : 6;

        res.render('admin-sodoghe', { 
            user: req.session.user, 
            cinemas,
            selectedCinema,
            roomCount,
            seatConfig,
            success: req.query.success || null,
            error: req.query.error || null
        });
    } catch (error) {
        console.error("Lỗi Sơ Đồ Ghế:", error);
        res.status(500).send("Lỗi tải trang thiết kế sơ đồ ghế");
    }
});

router.post('/so-do-ghe', async (req, res) => {
    try {
        const { cinema, rows, cols, roomCount, priceStandard, priceVIP, priceCouple, seatMatrix } = req.body;
        const selectedCinema = cinema || 'CGV Kim Cúc Plaza';
        const rNum = Math.max(1, Math.min(26, Number(rows) || 6));
        const cNum = Math.max(1, Math.min(30, Number(cols) || 10));
        const rmCount = Math.max(1, Math.min(20, Number(roomCount) || 6));
        const pStd = Math.max(0, Number(priceStandard) || 75000);
        const pVIP = Math.max(0, Number(priceVIP) || 95000);
        const pCouple = Math.max(0, Number(priceCouple) || 170000);

        let parsedMatrix = {};
        if (typeof seatMatrix === 'string' && seatMatrix.trim()) {
            try { parsedMatrix = JSON.parse(seatMatrix); } catch(e) {}
        } else if (typeof seatMatrix === 'object' && seatMatrix !== null) {
            parsedMatrix = seatMatrix;
        }

        const updateFields = {
            cinema: selectedCinema,
            rows: rNum,
            cols: cNum,
            priceStandard: pStd,
            priceVIP: pVIP,
            priceCouple: pCouple
        };
        if (Object.keys(parsedMatrix).length > 0) {
            updateFields.seatMatrix = parsedMatrix;
        }

        const cfg = await SeatConfig.findOneAndUpdate(
            { cinema: selectedCinema },
            { $set: updateFields },
            { upsert: true, new: true }
        );

        const generatedRooms = Array.from({ length: rmCount }, (_, idx) => ({
            name: `Phòng ${idx + 1}`,
            totalSeats: rNum * cNum,
            format: idx === 0 ? 'IMAX' : '2D'
        }));
        const codeMap = {
            'CGV Kim Cúc Plaza': 'CGV_QN',
            'Starlight Nguyễn Kim': 'STARLIGHT_QN',
            'DCine Quy Nhơn': 'DCINE_QN'
        };
        await Cinema.findOneAndUpdate(
            { name: selectedCinema },
            {
                $set: {
                    rooms: generatedRooms,
                    totalSeats: rmCount * rNum * cNum
                },
                $setOnInsert: {
                    name: selectedCinema,
                    code: codeMap[selectedCinema] || selectedCinema.toUpperCase().replace(/\s+/g, '_'),
                    location: 'TP. Quy Nhơn'
                }
            },
            { upsert: true, new: true }
        );

        if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
            return res.json({ success: true, message: `Đã lưu sơ đồ ghế & giá vé cho ${selectedCinema}!`, cfg });
        }
        res.redirect(`/admin/so-do-ghe?cinema=${encodeURIComponent(selectedCinema)}&success=${encodeURIComponent(`Đã lưu cấu hình ghế cho ${selectedCinema}!`)}`);
    } catch (err) {
        console.error('Lỗi lưu sơ đồ ghế:', err);
        if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
            return res.status(500).json({ success: false, message: err.message });
        }
        res.redirect('/admin/so-do-ghe?error=' + encodeURIComponent(err.message));
    }
});

function parseComboPrice(raw, defaultVal = null) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return defaultVal;
    const digits = String(raw).replace(/[^\d]/g, '');
    if (!digits) return defaultVal;
    const num = Number(digits);
    if (!Number.isFinite(num) || num <= 0) return defaultVal;
    return num < 1000 ? num * 1000 : num;
}

// 5. Quản lý Combo Bắp Nước F&B (CRUD MongoDB)
router.get('/combo', async (req, res) => {
    try {
        const combos = await FoodCombo.find().sort({ createdAt: -1 }).lean();
        res.render('admin-quanlycombo', {
            user: req.session.user,
            combos,
            success: req.query.success || null,
            error: req.query.error || null
        });
    } catch (error) {
        console.error("Lỗi Quản Lý Combo:", error);
        res.status(500).send("Lỗi tải trang quản lý combo bắp nước");
    }
});

// Thêm Combo mới
router.post('/combo/them', async (req, res) => {
    try {
        const { name, category, price, originalPrice, description, imageUrl, badge, flavors } = req.body;
        const flavorList = flavors ? flavors.split(',').map(f => f.trim()).filter(Boolean) : [];
        await FoodCombo.create({
            name,
            category: category || 'combo',
            price: parseComboPrice(price, 50000),
            originalPrice: parseComboPrice(originalPrice, null),
            description: description || '',
            imageUrl: imageUrl || 'https://images.unsplash.com/photo-1585647347483-22b66260dfff?auto=format&fit=crop&w=400&q=80',
            badge: badge || '',
            flavors: flavorList
        });
        res.redirect('/admin/combo?success=' + encodeURIComponent(`Đã thêm combo "${name}" mới thành công!`));
    } catch (error) {
        console.error("Lỗi thêm combo:", error);
        res.redirect('/admin/combo?error=' + encodeURIComponent('Lỗi thêm combo: ' + error.message));
    }
});

// Sửa Combo
router.post('/combo/sua/:id', async (req, res) => {
    try {
        const { name, category, price, originalPrice, description, imageUrl, badge, flavors, isActive } = req.body;
        const flavorList = flavors ? flavors.split(',').map(f => f.trim()).filter(Boolean) : [];
        await FoodCombo.findByIdAndUpdate(req.params.id, {
            name,
            category: category || 'combo',
            price: parseComboPrice(price, 50000),
            originalPrice: parseComboPrice(originalPrice, null),
            description: description || '',
            imageUrl: imageUrl || 'https://images.unsplash.com/photo-1585647347483-22b66260dfff?auto=format&fit=crop&w=400&q=80',
            badge: badge || '',
            flavors: flavorList,
            isActive: isActive === 'false' ? false : true
        });
        res.redirect('/admin/combo?success=' + encodeURIComponent(`Đã cập nhật combo "${name}" thành công!`));
    } catch (error) {
        console.error("Lỗi sửa combo:", error);
        res.redirect('/admin/combo?error=' + encodeURIComponent('Lỗi cập nhật combo: ' + error.message));
    }
});

// Xóa Combo
router.post('/combo/xoa/:id', async (req, res) => {
    try {
        await FoodCombo.findByIdAndDelete(req.params.id);
        res.redirect('/admin/combo?success=' + encodeURIComponent('Đã xóa combo bắp nước khỏi thực đơn!'));
    } catch (error) {
        console.error("Lỗi xóa combo:", error);
        res.redirect('/admin/combo?error=' + encodeURIComponent('Lỗi xóa combo: ' + error.message));
    }
});

module.exports = router;