// File: dieu-huong/khach-hang.js
const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const Movie = require('../models/Movie');
const User = require('../models/User'); 
const Ticket = require('../models/Ticket');
const FoodOrder = require('../models/FoodOrder'); 
const Voucher = require('../models/Voucher');
const FoodCombo = require('../models/FoodCombo');
const SeatLock = require('../models/SeatLock');
const FlashSale = require('../models/FlashSale');
const SeatConfig = require('../models/SeatConfig');
const Review = require('../models/Review');
const { checkLogin } = require('../trung-gian/xac-thuc');
const { isPastShowtime, calculateSeatsPrice, calculateCombosTotal, computeVoucherDiscount, validatePasswordStrength } = require('../tien-ich/dat-ve');

// Hàm kiểm tra ObjectId MongoDB hợp lệ chống lỗi 500 CastError
function isValidObjectId(id) {
    return mongoose.Types.ObjectId.isValid(id) && (String(new mongoose.Types.ObjectId(id)) === String(id));
}

// Kiểm tra xem mã Flash Sale có thuộc đợt đang hoạt động hay đã hết hạn / kết thúc
async function validateFlashSaleActive(voucher, upperCode) {
    const now = new Date();
    if (voucher.expiryDate && new Date(voucher.expiryDate) < now) {
        return { valid: false, message: `Mã Flash Sale ${upperCode} đã hết hạn sử dụng!` };
    }
    if (voucher.flashStartTime && now < new Date(voucher.flashStartTime)) {
        return { valid: false, message: `Mã Flash Sale ${upperCode} chưa tới khung giờ mở áp dụng!` };
    }
    if (voucher.flashEndTime && now > new Date(voucher.flashEndTime)) {
        return { valid: false, message: `Đợt Flash Sale của mã ${upperCode} đã kết thúc!` };
    }
    const latestSale = await FlashSale.findOne({ voucherCode: upperCode }).sort({ endTime: -1 }).lean();
    if (latestSale) {
        if (!latestSale.isActive) {
            return { valid: false, message: `Đợt Flash Sale của mã ${upperCode} đã tạm dừng hoặc kết thúc!` };
        }
        if (now < new Date(latestSale.startTime) || now > new Date(latestSale.endTime)) {
            return { valid: false, message: `Mã Flash Sale ${upperCode} thuộc đợt đã kết thúc hoặc chưa mở!` };
        }
    }
    return { valid: true, salePrice: (latestSale && latestSale.salePrice) ? Number(latestSale.salePrice) : 19000 };
}

// Lấy danh sách voucher khả dụng cho đặt vé (lọc bỏ mã đã dùng, mã hết hạn và mã Flash Sale của đợt cũ)
async function getAvailableMovieVouchersForUser(userId) {
    const now = new Date();
    let savedVouchers = [];
    let usedVoucherCodes = [];

    const allFlashSales = await FlashSale.find().lean();
    const allFlashCodes = new Set();
    const activeFlashCodes = new Set();
    allFlashSales.forEach(fs => {
        if (!fs || !fs.voucherCode) return;
        const c = fs.voucherCode.trim().toUpperCase();
        allFlashCodes.add(c);
        if (fs.isActive && new Date(fs.startTime) <= now && new Date(fs.endTime) >= now) {
            activeFlashCodes.add(c);
        }
    });

    const isVoucherCurrentlyValid = (v) => {
        if (!v || !v.code) return false;
        const upper = v.code.trim().toUpperCase();
        if (usedVoucherCodes.includes(upper)) return false;
        if (v.expiryDate && new Date(v.expiryDate) < now) return false;
        if (v.flashStartTime && new Date(v.flashStartTime) > now) return false;
        if (v.flashEndTime && new Date(v.flashEndTime) < now) return false;
        if (allFlashCodes.has(upper) && !activeFlashCodes.has(upper)) return false;
        return true;
    };

    if (userId) {
        const currentUserWithVouchers = await User.findById(userId).populate('vouchers');
        if (currentUserWithVouchers) {
            const uList = Array.isArray(currentUserWithVouchers.usedVouchers)
                ? currentUserWithVouchers.usedVouchers.map(c => String(c).trim().toUpperCase())
                : [];
            const userTickets = await Ticket.find({
                user: currentUserWithVouchers._id,
                voucherCode: { $exists: true, $ne: '' }
            }).lean();
            const ticketCodes = userTickets.map(t => (t.voucherCode || '').trim().toUpperCase()).filter(Boolean);
            usedVoucherCodes = Array.from(new Set([...uList, ...ticketCodes]));

            if (currentUserWithVouchers.vouchers) {
                savedVouchers = currentUserWithVouchers.vouchers.filter(isVoucherCurrentlyValid);
            }
        }
    }

    let vouchers = await Voucher.find({
        isReward: { $ne: true },
        applicableTo: { $in: ['all', 'movie'] },
        $or: [{ expiryDate: { $gte: now } }, { expiryDate: null }]
    }).sort({ discountValue: -1 }).lean();
    vouchers = vouchers.filter(isVoucherCurrentlyValid);

    return { savedVouchers, vouchers, usedVoucherCodes };
}

router.get('/', async (req, res) => {
    try {
        const allShowing = await Movie.find({ status: 'DangChieu' }).sort({ createdAt: -1 });
        const [allCounts, reviewStats] = await Promise.all([
            Ticket.aggregate([
                { $match: { movie: { $ne: null } } },
                { $group: { _id: '$movie', count: { $sum: { $max: [1, { $size: { $ifNull: ['$seats', []] } }] } } } }
            ]),
            Review.aggregate([
                { $group: { _id: '$movie', avgRating: { $avg: '$rating' }, count: { $sum: 1 } } }
            ])
        ]);
        const totalMap = new Map(allCounts.map(x => [String(x._id), x.count]));
        const reviewMap = new Map(reviewStats.map(x => [String(x._id), { avg: Number(x.avgRating || 0).toFixed(1), count: x.count }]));
        let movies = allShowing.map(m => {
            const obj = m.toObject();
            obj.totalViews = totalMap.get(String(m._id)) || 0;
            const rv = reviewMap.get(String(m._id));
            obj.avgRating = rv ? rv.avg : null;
            obj.reviewCount = rv ? rv.count : 0;
            return obj;
        });
        const top3 = [...movies].filter(m => m.totalViews > 0).sort((a, b) => b.totalViews - a.totalViews).slice(0, 3);
        const rankMap = new Map(top3.map((m, i) => [String(m._id), i + 1]));
        movies.forEach(m => { m.rank = rankMap.get(String(m._id)) || null; });
        movies.sort((a, b) => {
            const ra = a.rank || 999;
            const rb = b.rank || 999;
            if (ra !== rb) return ra - rb;
            return (b.totalViews - a.totalViews) || (new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        });
        movies = movies.slice(0, 4);

        const topVouchers = await Voucher.find({ isReward: { $ne: true }, $or: [{ expiryDate: { $gte: new Date() } }, { expiryDate: null }] }).limit(2);
        const combos = await FoodCombo.find({ isActive: true }).sort({ createdAt: -1 }).limit(2);
        res.render('trangchu', { movies, vouchers: topVouchers, combos });
    } catch (error) { res.status(500).send("Lỗi máy chủ"); }
});

router.get('/phim', async (req, res) => {
    try {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        await Movie.updateMany(
            { status: 'SapChieu', releaseDate: { $lte: today } },
            { $set: { status: 'DangChieu' } }
        );

        const currentStatus = req.query.status;
        const currentSort = req.query.sort || 'popular';
        const query = (!currentStatus || currentStatus === 'TatCa') ? {} : { status: currentStatus };
        const rawMovies = await Movie.find(query).sort({ createdAt: -1 });

        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const [allCounts, recentCounts, reviewStats, rawGenres] = await Promise.all([
            Ticket.aggregate([
                { $match: { movie: { $ne: null } } },
                { $group: { _id: '$movie', count: { $sum: { $max: [1, { $size: { $ifNull: ['$seats', []] } }] } } } }
            ]),
            Ticket.aggregate([
                { $match: { movie: { $ne: null }, createdAt: { $gte: sevenDaysAgo } } },
                { $group: { _id: '$movie', count: { $sum: { $max: [1, { $size: { $ifNull: ['$seats', []] } }] } } } }
            ]),
            Review.aggregate([
                { $group: { _id: '$movie', avgRating: { $avg: '$rating' }, count: { $sum: 1 } } }
            ]),
            Movie.distinct('genre')
        ]);

        const genreSet = new Set();
        (rawGenres || []).forEach(g => {
            String(g || '').split(',').forEach(part => {
                const clean = part.trim();
                if (clean) genreSet.add(clean);
            });
        });
        const genres = [...genreSet].sort((a, b) => a.localeCompare(b, 'vi'));

        const totalMap = new Map(allCounts.map(x => [String(x._id), x.count]));
        const recentMap = new Map(recentCounts.map(x => [String(x._id), x.count]));
        const reviewMap = new Map(reviewStats.map(x => [String(x._id), { avg: Number(x.avgRating || 0).toFixed(1), count: x.count }]));

        let movies = rawMovies.map((m, idx) => {
            const obj = m.toObject();
            const idStr = String(m._id);
            const totalViews = totalMap.get(idStr) || 0;
            const recentViews = recentMap.get(idStr) || 0;
            const rv = reviewMap.get(idStr);
            obj.totalViews = totalViews;
            obj.recentViews = recentViews;
            obj.avgRating = rv ? rv.avg : null;
            obj.reviewCount = rv ? rv.count : 0;
            obj.isNew = idx < 3 || (m.createdAt && m.createdAt >= sevenDaysAgo);
            obj.isTrending = recentViews > 0;
            obj.isHot = (m.originalPrice && m.price && m.originalPrice > m.price) || totalViews >= 3;
            return obj;
        });

        const topViewedList = [...movies]
            .filter(m => m.totalViews > 0 && m.status !== 'SapChieu')
            .sort((a, b) => b.totalViews - a.totalViews)
            .slice(0, 3);
        const rankMap = new Map(topViewedList.map((m, i) => [String(m._id), i + 1]));
        const topViewedIds = new Set(rankMap.keys());
        movies.forEach(m => {
            const idStr = String(m._id);
            m.isMostViewed = topViewedIds.has(idStr);
            m.rank = rankMap.get(idStr) || null;
        });

        if (currentStatus === 'SapChieu') {
            movies.sort((a, b) => new Date(a.releaseDate || 0) - new Date(b.releaseDate || 0));
        } else if (currentSort === 'trending') {
            movies.sort((a, b) => (b.recentViews - a.recentViews) || (b.totalViews - a.totalViews));
        } else if (currentSort === 'hot') {
            movies.sort((a, b) => (Number(b.isHot) - Number(a.isHot)) || (b.totalViews - a.totalViews));
        } else if (currentSort === 'most-viewed') {
            movies.sort((a, b) => (b.totalViews - a.totalViews));
        } else if (currentSort === 'newest') {
            movies.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
        } else {
            // popular (default): No.1 -> No.2 -> No.3 -> DangChieu (newest) -> SapChieu
            movies.sort((a, b) => {
                const ra = a.rank || 999;
                const rb = b.rank || 999;
                if (ra !== rb) return ra - rb;
                const sa = a.status === 'SapChieu' ? 1 : 0;
                const sb = b.status === 'SapChieu' ? 1 : 0;
                if (sa !== sb) return sa - sb;
                return (b.totalViews - a.totalViews) || (new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
            });
        }

        const watchlistIds = (req.session && req.session.user && Array.isArray(req.session.user.watchlist))
            ? req.session.user.watchlist.map(id => String(id._id || id))
            : [];
        res.render('trangdanhsachphim', { movies, genres, watchlistIds, currentStatus: currentStatus || 'TatCa', currentSort, tuKhoa: '' });
    } catch (error) { res.status(500).send("Lỗi tải danh sách phim"); }
});

router.get('/he-thong-rap', (req, res) => res.render('tranghethongrap'));

// [MỚI - GIAI ĐOẠN 2] Trang mua riêng Bắp Nước & Đồ Ăn Concessions đọc trực tiếp từ MongoDB FoodCombo
router.get(['/bap-nuoc', '/combo', '/am-thuc'], async (req, res) => {
    try {
        const combos = await FoodCombo.find({ isActive: true }).sort({ category: 1, price: 1 }).lean();
        res.render('trangbapnuoc', { user: req.session.user || null, combos });
    } catch (err) {
        console.error("Lỗi tải bắp nước:", err);
        res.render('trangbapnuoc', { user: req.session.user || null, combos: [] });
    }
});

router.get(['/chi-tiet-phim/:id', '/phim/:id'], async (req, res, next) => {
    try {
        if (!isValidObjectId(req.params.id)) {
            return res.status(404).render('404', { title: '404 — Không Tìm Thấy Phim' });
        }
        const phim = await Movie.findById(req.params.id);
        if (!phim) return res.status(404).render('404', { title: '404 — Không Tìm Thấy Phim' });

        // Lấy danh sách đánh giá từ người xem thật
        const reviews = await Review.find({ movie: phim._id }).populate('user', 'hoTen hangHoiVien').sort({ createdAt: -1 });
        const avgRating = reviews.length ? (reviews.reduce((acc, r) => acc + (r.rating || 5), 0) / reviews.length).toFixed(1) : '5.0';

        // Kiểm tra xem người dùng hiện tại đã mua vé xem phim này chưa (chỉ sau khi xem mới được đánh giá)
        let hasWatched = false;
        let alreadyReviewed = false;
        let myReview = null;
        if (req.session.user && req.session.user._id) {
            const ticket = await Ticket.findOne({ user: req.session.user._id, movie: phim._id });
            if (ticket) hasWatched = true;
            myReview = await Review.findOne({ user: req.session.user._id, movie: phim._id });
            if (myReview) alreadyReviewed = true;
        }

        // Tính số ghế còn trống theo từng suất chiếu (cinema|date|time)
        const [seatConfigs, soldByShowtime, lockedByShowtime] = await Promise.all([
            SeatConfig.find().lean(),
            Ticket.aggregate([
                { $match: { movie: phim._id } },
                { $group: { _id: { cinema: '$cinema', showDate: '$showDate', showTime: '$showTime' }, count: { $sum: { $size: { $ifNull: ['$seats', []] } } } } }
            ]),
            SeatLock.aggregate([
                { $match: { movieId: phim._id } },
                { $group: { _id: { cinema: '$cinema', showDate: '$showDate', showTime: '$showTime' }, count: { $sum: 1 } } }
            ])
        ]);

        const capacityMap = {};
        seatConfigs.forEach(cfg => {
            if (!cfg.cinema) return;
            let total = (cfg.rows || 7) * (cfg.cols || 10);
            if (Array.isArray(cfg.seatMatrix)) {
                const activeSeats = cfg.seatMatrix.flat().filter(cell => cell && cell !== 'empty' && cell !== 'aisle').length;
                if (activeSeats > 0) total = activeSeats;
            }
            capacityMap[cfg.cinema] = total;
        });

        const takenMap = {};
        [...soldByShowtime, ...lockedByShowtime].forEach(item => {
            if (!item._id) return;
            const key = `${item._id.cinema}|${item._id.showDate}|${item._id.showTime}`;
            takenMap[key] = (takenMap[key] || 0) + (item.count || 0);
        });

        const isWatchlisted = Boolean(
            req.session && req.session.user && Array.isArray(req.session.user.watchlist) &&
            req.session.user.watchlist.some(id => String(id._id || id) === String(phim._id))
        );

        res.render('trangchitietphim', { 
            phim, 
            user: req.session.user || null, 
            title: phim.title,
            reviews,
            avgRating,
            hasWatched,
            alreadyReviewed,
            myReview,
            isWatchlisted,
            capacityMap,
            takenMap
        });
    } catch (error) { next(error); }
});

// Hàm bảo mật: Thoát ký tự đặc biệt trong Regex chống tấn công ReDoS
function escapeRegex(text) {
    return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

router.get('/api/tim-kiem', async (req, res) => {
    try {
        const tuKhoa = (req.query.tuKhoa || '').trim();
        if (!tuKhoa) {
            if (req.query.goiY === '1') {
                const suggested = await Movie.find({ status: 'DangChieu' })
                    .sort({ createdAt: -1 })
                    .limit(4)
                    .select('title posterUrl ageRating status genre _id');
                return res.json(suggested);
            }
            return res.json([]);
        }
        const safeQuery = escapeRegex(tuKhoa);
        res.json(await Movie.find({
            $or: [
                { title: { $regex: safeQuery, $options: 'i' } },
                { genre: { $regex: safeQuery, $options: 'i' } },
                { director: { $regex: safeQuery, $options: 'i' } }
            ]
        }).limit(6).select('title posterUrl ageRating status genre _id'));
    } catch (error) { res.status(500).json({ error: "Lỗi hệ thống" }); }
});

router.get('/tim-kiem', async (req, res) => {
    try {
        const keyword = (req.query.keyword || '').trim();
        const genre = (req.query.genre || '').trim();
        const cinema = (req.query.cinema || '').trim();
        const status = (req.query.status || '').trim();
        const ageRating = (req.query.ageRating || '').trim();

        const mongoQuery = {};

        if (keyword) {
            const safe = escapeRegex(keyword);
            mongoQuery.$or = [
                { title: { $regex: safe, $options: 'i' } },
                { director: { $regex: safe, $options: 'i' } },
                { genre: { $regex: safe, $options: 'i' } },
                { description: { $regex: safe, $options: 'i' } }
            ];
        }

        if (genre && genre !== 'all') {
            mongoQuery.genre = { $regex: escapeRegex(genre), $options: 'i' };
        }

        if (cinema && cinema !== 'all') {
            mongoQuery['showtimes.cinema'] = { $regex: escapeRegex(cinema), $options: 'i' };
        }

        if (status && status !== 'all') {
            mongoQuery.status = status;
        }

        if (ageRating && ageRating !== 'all') {
            mongoQuery.ageRating = ageRating;
        }

        const movies = await Movie.find(mongoQuery).sort({ createdAt: -1 });
        res.render('trangtimkiem', { 
            movies, 
            tuKhoa: keyword, 
            filters: { genre, cinema, status, ageRating },
            user: req.session.user || null, 
            title: `Tìm Kiếm: "${keyword || 'Toàn Bộ Phim'}" — CineGo` 
        });
    } catch (error) { 
        console.error("Lỗi máy chủ khi tìm kiếm:", error);
        res.status(500).send("Lỗi máy chủ khi tìm kiếm"); 
    }
});

// [VÁ LỖ HỔNG IDOR] Kiểm tra quyền sở hữu vé trước khi cho phép xóa
router.post('/tai-khoan/ve-cua-toi/xoa/:id', checkLogin, async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) {
            return res.redirect('/tai-khoan/ve-cua-toi');
        }
        let ticket = await Ticket.findById(req.params.id).populate('movie');
        let isFoodOrder = false;
        if (!ticket) {
            ticket = await FoodOrder.findById(req.params.id);
            isFoodOrder = Boolean(ticket);
        }
        if (!ticket) return res.redirect('/tai-khoan/ve-cua-toi');
        
        // Chỉ chính chủ tài khoản mua vé hoặc Admin mới có quyền xóa
        const isOwner = ticket.user && ticket.user.toString() === req.session.user._id.toString();
        const isAdmin = req.session.user.vaiTro === 'admin';
        if (!isOwner && !isAdmin) {
            return res.redirect('/tai-khoan/ve-cua-toi?error=unauthorized');
        }
        
        if (!isFoodOrder) {
            const today = new Date(); today.setHours(0, 0, 0, 0); 
            const showDate = new Date(ticket.showDate); showDate.setHours(0, 0, 0, 0);
            if (ticket.movie && showDate > today) {
                return res.redirect('/tai-khoan/ve-cua-toi?error=active_showtime');
            }
            await Ticket.findByIdAndDelete(req.params.id);
        } else {
            await FoodOrder.findByIdAndDelete(req.params.id);
        }
        res.redirect('/tai-khoan/ve-cua-toi?success=' + encodeURIComponent('Đã xóa vé khỏi lịch sử thành công.'));
    } catch (error) { 
        res.redirect('/tai-khoan/ve-cua-toi?error=' + encodeURIComponent(error.message)); 
    }
});

// Thời gian giữ ghế chuẩn rạp chiếu phim: Đúng 5 phút (300 giây) khớp trọn vẹn với đồng hồ đếm ngược UI và TTL Index MongoDB
const SEAT_HOLD_TIMEOUT_MS = 5 * 60 * 1000; // 300,000 ms (5 phút)
const SEAT_HOLD_LEASE_MS = SEAT_HOLD_TIMEOUT_MS; // Bí danh tương thích
const SEAT_CHECKOUT_GRACE_MS = 5 * 60 * 1000 + 60 * 1000; // 360,000 ms (6 phút: 5 phút giữ chỗ + 1 phút bù trễ mạng/chuyển app ngân hàng)

router.get('/dat-ve/:id', checkLogin, async (req, res, next) => {
    try { 
        if (!isValidObjectId(req.params.id)) {
            return res.status(404).render('404', { title: '404 — Không Tìm Thấy Suất Chiếu' });
        }
        // 1. Dọn dẹp ghế giữ quá hạn 5 phút trong toàn hệ thống
        const lockThreshold = new Date(Date.now() - SEAT_HOLD_TIMEOUT_MS);
        await SeatLock.deleteMany({ createdAt: { $lt: lockThreshold } });

        // 2. Tự động giải phóng ghế của chính tài khoản này khi họ quay về trang chọn ghế
        // (Xử lý dứt điểm khi người dùng bấm 'Hủy giữ ghế & đổi suất', reload trang, mất wifi quay lại)
        const currentUserId = req.session.user && req.session.user._id 
            ? req.session.user._id.toString() 
            : (req.session.id || 'guest');

        if (currentUserId && currentUserId !== 'guest') {
            await SeatLock.deleteMany({ movieId: req.params.id, userId: currentUserId });
        }
        if (req.query.seats) {
            const seatsToClear = req.query.seats.split(',').map(s => s.trim()).filter(Boolean);
            if (seatsToClear.length > 0) {
                await SeatLock.deleteMany({ movieId: req.params.id, seat: { $in: seatsToClear } });
            }
        }

        const phim = await Movie.findById(req.params.id);
        if (!phim) return res.status(404).render('404', { title: '404 — Không Tìm Thấy Suất Chiếu' });
        const targetCinema = req.query.cinema || 'CGV Kim Cúc Plaza';
        const seatConfig = (await SeatConfig.findOne({ cinema: targetCinema }).lean()) || (await SeatConfig.findOne().lean());
        const combos = await FoodCombo.find({ isActive: true }).sort({ category: 1, price: 1 }).lean();
        
        const { savedVouchers, vouchers, usedVoucherCodes } = await getAvailableMovieVouchersForUser(
            req.session.user && req.session.user._id
        );

        res.render('trangdatvephim', { phim, seatConfig, combos, vouchers: vouchers || [], savedVouchers: savedVouchers || [], usedVoucherCodes, error: req.query.error || null }); 
    } catch (error) { next(error); }
});

// Điều hướng an toàn nếu người dùng refresh trang thanh toán hoặc truy cập trực tiếp
router.get('/thanh-toan', checkLogin, (req, res) => {
    res.redirect('/phim?warning=' + encodeURIComponent('Vui lòng chọn phim và suất chiếu trước khi thanh toán!'));
});

router.post('/thanh-toan', checkLogin, async (req, res) => {
    try {
        const { movieId, cinema, showDate, showTime, seats, total, comboDetails, comboTotal, preVoucher, payment_method, voucherCode, discountAmount, finalAmount } = req.body;
        const phim = await Movie.findById(movieId);
        const selectedCinema = cinema || 'CGV Kim Cúc Plaza';
        const seatList = seats ? seats.split(',').map(s => s.trim()).filter(Boolean) : [];
        const currentUserId = req.session.user._id ? req.session.user._id.toString() : 'guest';
        const seatVersions = {};

        // 0. Chống đặt vé các suất chiếu trong quá khứ (Thời gian thực)
        const pastCheck = isPastShowtime(showDate, showTime);
        if (pastCheck.isPast) {
            const msg = pastCheck.reason === 'date'
                ? 'Suất chiếu này đã thuộc về ngày trong quá khứ! Vui lòng chọn lịch chiếu từ hôm nay trở đi.'
                : `Suất chiếu lúc ${showTime} hôm nay đã bắt đầu hoặc đã qua giờ chiếu! Vui lòng chọn suất chiếu khác.`;
            return res.redirect(`/dat-ve/${movieId}?error=${encodeURIComponent(msg)}`);
        }

        if (seatList.length > 0) {
            // 0.1 Tự động giải phóng toàn bộ các ghế giữ đã quá hạn 5 phút trong DB
            const lockThreshold = new Date(Date.now() - SEAT_HOLD_TIMEOUT_MS);
            await SeatLock.deleteMany({ createdAt: { $lt: lockThreshold } });

            // 1. Kiểm tra xem các ghế này đã được xuất vé trong DB chưa
            const soldTickets = await Ticket.findOne({
                movie: movieId,
                cinema: selectedCinema,
                showDate,
                showTime,
                seats: { $in: seatList }
            });
            if (soldTickets) {
                return res.redirect(`/dat-ve/${movieId}?error=${encodeURIComponent('Rất tiếc! Một trong các ghế bạn chọn đã được khách hàng khác thanh toán trước.')}`);
            }

            // 2. Kiểm tra xem có người khác đang giữ ghế trong 5 phút không
            const lockedByOthers = await SeatLock.find({
                movieId,
                cinema: selectedCinema,
                showDate,
                showTime,
                seat: { $in: seatList },
                userId: { $ne: currentUserId },
                createdAt: { $gte: lockThreshold }
            });
            if (lockedByOthers.length > 0) {
                const names = lockedByOthers.map(l => l.seat).join(', ');
                return res.redirect(`/dat-ve/${movieId}?error=${encodeURIComponent(`Ghế (${names}) đang có người chọn. Vui lòng chọn ghế khác!`)}`);
            }

            // 3. Khóa ghế nguyên tử chống Race Condition từng mili-giây (Atomic Conditional Lock & Rollback)
            const acquiredLocks = [];
            let conflictSeat = null;

            for (const s of seatList) {
                // 3.1 Thử cập nhật nếu ghế đã thuộc về chính mình hoặc khóa cũ đã quá hạn nhịp tim (45s)
                const updated = await SeatLock.findOneAndUpdate(
                    {
                        movieId,
                        cinema: selectedCinema,
                        showDate,
                        showTime,
                        seat: s,
                        $or: [
                            { userId: currentUserId },
                            { createdAt: { $lt: lockThreshold } }
                        ]
                    },
                    { 
                        $set: { userId: currentUserId, createdAt: new Date() },
                        $inc: { version: 1 } // Tăng version theo chuẩn CAS (Compare-And-Swap)
                    },
                    { new: true }
                );

                if (updated) {
                    seatVersions[s] = updated.version || 1;
                    acquiredLocks.push(s);
                    continue;
                }

                // 3.2 Nếu chưa có trong DB, thử chèn mới (Insert)
                try {
                    const createdLock = await SeatLock.create({
                        movieId,
                        cinema: selectedCinema,
                        showDate,
                        showTime,
                        seat: s,
                        userId: currentUserId,
                        createdAt: new Date()
                    });
                    seatVersions[s] = createdLock.version || 1;
                    acquiredLocks.push(s);
                } catch (insertErr) {
                    // Mã lỗi E11000: Có khách khác vừa chiếm ghế này trước đúng vài mili-giây
                    conflictSeat = s;
                    break;
                }
            }

            // Nếu có ghế bị tranh chấp mili-giây hoặc không khóa đủ toàn bộ ghế yêu cầu:
            if (conflictSeat || acquiredLocks.length !== seatList.length) {
                // Rollback: Giải phóng ngay các ghế vừa giữ dở dang để trả lại kho cho khách khác
                if (acquiredLocks.length > 0) {
                    await SeatLock.deleteMany({
                        movieId,
                        cinema: selectedCinema,
                        showDate,
                        showTime,
                        seat: { $in: acquiredLocks },
                        userId: currentUserId
                    });
                }
                return res.redirect(`/dat-ve/${movieId}?error=${encodeURIComponent(`Rất tiếc! Ghế (${conflictSeat || 'đã chọn'}) vừa có khách hàng khác nhanh tay chọn trước trong tích tắc. Vui lòng chọn ghế khác!`)}`);
            }
            emitSeatUpdate(req, movieId, selectedCinema, showDate, showTime);
        }

        const { savedVouchers, vouchers, usedVoucherCodes } = await getAvailableMovieVouchersForUser(
            req.session.user && req.session.user._id
        );
        const availableCombos = await FoodCombo.find({ isActive: true }).sort({ category: 1, price: 1 }).lean();
        const seatConfig = (await SeatConfig.findOne({ cinema: selectedCinema }).lean()) || (await SeatConfig.findOne().lean());
        const safeDiscount = Number(discountAmount) || 0;
        const safeTotal = Number(total) || 0;
        const calcFinal = Number(finalAmount) > 0 ? Number(finalAmount) : Math.max(0, safeTotal - safeDiscount);
        res.render('trangthanhtoan', { 
            phim, 
            seatConfig,
            cinema: selectedCinema, 
            showDate, 
            showTime, 
            seats: seatList, 
            total: safeTotal, 
            comboDetails, 
            comboTotal: Number(comboTotal) || 0, 
            vouchers, 
            savedVouchers, 
            usedVoucherCodes,
            availableCombos, 
            preVoucher: preVoucher || voucherCode || '',
            selectedPaymentMethod: payment_method || 'momo',
            appliedVoucherCode: voucherCode || '',
            voucherDiscount: safeDiscount,
            finalAmount: calcFinal,
            seatVersions: JSON.stringify(seatVersions)
        });
    } catch(error) { 
        console.error("Lỗi thanh toán:", error);
        res.status(500).send("Lỗi thanh toán: " + error.message); 
    }
});

// [GIA CỐ BẢO MẬT & CHỐNG DOUBLE BOOKING] Xác thực giá tiền và kiểm tra trùng ghế ở Backend
router.post('/xac-nhan-thanh-toan', checkLogin, async (req, res, next) => {
    try {
        const { phimId, cinema, showDate, showTime, seats, total, finalAmount, payment_method, comboDetails, comboTotal, voucherCode, discountAmount } = req.body;
        
        if (!seats || seats.trim() === '') {
            return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent('Vui lòng chọn ít nhất 1 ghế trước khi thanh toán!')}`);
        }

        const pastCheck = isPastShowtime(showDate, showTime);
        if (pastCheck.isPast) {
            const msg = pastCheck.reason === 'date'
                ? 'Suất chiếu này đã thuộc về ngày trong quá khứ!'
                : `Suất chiếu lúc ${showTime} hôm nay đã qua giờ bắt đầu! Vui lòng chọn suất chiếu khác.`;
            return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent(msg)}`);
        }

        const seatList = seats.split(',').map(s => s.trim()).filter(Boolean);
        const selectedCinema = cinema || 'CGV Kim Cúc Plaza';

        // 1. Kiểm tra chống trùng ghế: Ghế đã được đặt trong DB cho cùng suất chưa?
        const duplicateBooking = await Ticket.findOne({
            movie: phimId,
            cinema: selectedCinema,
            showDate: showDate,
            showTime: showTime,
            seats: { $in: seatList }
        });

        if (duplicateBooking) {
            return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent('Rất tiếc! Một trong các ghế bạn chọn vừa được khách hàng khác thanh toán trước. Vui lòng chọn ghế khác.')}`);
        }

        // 1.1 Thu hồi khóa ghế nguyên tử (Atomic Claim + Optimistic Locking version CAS) để chống bấm thanh toán 2 lần liên tiếp
        const currentUserId = req.session.user._id.toString();
        const checkoutGraceThreshold = new Date(Date.now() - SEAT_CHECKOUT_GRACE_MS);
        let parsedSeatVersions = {};
        try {
            if (req.body.seatVersions) parsedSeatVersions = JSON.parse(req.body.seatVersions);
        } catch (e) { parsedSeatVersions = {}; }

        const claimedLocks = [];
        for (const s of seatList) {
            const lockFilter = {
                movieId: phimId,
                cinema: selectedCinema,
                showDate: showDate,
                showTime: showTime,
                seat: s,
                userId: currentUserId,
                processing: { $ne: true },
                createdAt: { $gte: checkoutGraceThreshold }
            };
            if (parsedSeatVersions && typeof parsedSeatVersions[s] === 'number') {
                lockFilter.version = parsedSeatVersions[s];
            }
            const lockDoc = await SeatLock.findOneAndUpdate(
                lockFilter,
                { $set: { processing: true }, $inc: { version: 1 } },
                { new: true }
            ).lean();
            if (!lockDoc) break;
            claimedLocks.push(lockDoc);
        }

        const releaseProcessingLocks = async () => {
            if (claimedLocks.length > 0) {
                await SeatLock.updateMany(
                    { _id: { $in: claimedLocks.map(l => l._id) } },
                    { $set: { processing: false } }
                ).catch(() => {});
            }
        };

        if (claimedLocks.length !== seatList.length) {
            await releaseProcessingLocks();
            return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent('Phiên giữ ghế của bạn đã hết hạn hoặc đang được xử lý ở tab khác. Vui lòng chọn lại ghế!')}`);
        }

        // 2. Tính toán lại toàn bộ giá vé & combo ở Backend từ DB (Chống sửa giá POST request)
        const [seatCfg, activeCombos] = await Promise.all([
            SeatConfig.findOne({ cinema: selectedCinema }).lean().then(c => c || SeatConfig.findOne().lean()),
            FoodCombo.find({ isActive: true }).lean()
        ]);
        const calculatedSeatPrice = calculateSeatsPrice(seatList, seatCfg);
        const safeComboTotal = calculateCombosTotal(comboDetails, activeCombos);
        const expectedBaseTotal = calculatedSeatPrice + safeComboTotal;

        // 3. Xử lý Voucher và Kiểm tra tính hợp lệ, trừ voucher 1 lần duy nhất
        let appliedDiscount = 0;
        let validVoucherCode = '';
        let voucherToRemoveId = null;
        const userInDb = await User.findById(req.session.user._id).lean();

        if (voucherCode && voucherCode.trim()) {
            const upperCode = voucherCode.trim().toUpperCase();
            let v = await Voucher.findOne({ code: upperCode });
            let isFS = Boolean(v && (v.isFlashSale || upperCode === 'FLASH19K' || upperCode.startsWith('FLASH')));
            if (!v) {
                const fs = await FlashSale.findOne({ voucherCode: upperCode }).sort({ endTime: -1 }).lean();
                if (fs) {
                    isFS = true;
                    v = {
                        code: fs.voucherCode,
                        title: fs.title,
                        discountType: 'fixed',
                        discountValue: Math.max(0, (fs.originalPrice || 95000) - (fs.salePrice || 19000)),
                        salePrice: fs.salePrice || 19000,
                        minOrderValue: 0,
                        expiryDate: fs.endTime,
                        flashStartTime: fs.startTime,
                        flashEndTime: fs.endTime,
                        isFlashSale: true,
                        applicableTo: 'movie'
                    };
                } else if (upperCode === 'CINEGO50K') v = { code: 'CINEGO50K', discountType: 'fixed', discountValue: 50000, minOrderValue: 0, applicableTo: 'all' };
                else if (upperCode === 'CHAOBANMOI') v = { code: 'CHAOBANMOI', discountType: 'fixed', discountValue: 20000, minOrderValue: 0, applicableTo: 'all' };
                else if (upperCode === 'VIP20') v = { code: 'VIP20', discountType: 'percentage', discountValue: 20, minOrderValue: 0, applicableTo: 'all' };
            }
            if (v && (v.isFlashSale || upperCode === 'FLASH19K' || upperCode.startsWith('FLASH'))) {
                isFS = true;
                v.isFlashSale = true;
                v.minOrderValue = 0;
                v.applicableTo = 'movie';
            }
            let hasUsed = false;
            if (isFS) {
                const waveQuery = { user: req.session.user._id, voucherCode: upperCode };
                if (v.flashStartTime && v.flashEndTime) {
                    waveQuery.createdAt = { $gte: new Date(v.flashStartTime), $lte: new Date(v.flashEndTime) };
                }
                hasUsed = Boolean(await Ticket.exists(waveQuery));
            } else {
                hasUsed = (userInDb && Array.isArray(userInDb.usedVouchers) && userInDb.usedVouchers.includes(upperCode))
                    || Boolean(await Ticket.exists({ user: req.session.user._id, voucherCode: upperCode }));
            }

            if (hasUsed) {
                await releaseProcessingLocks();
                return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent(`Mã voucher ${upperCode} đã được bạn sử dụng trước đó. Mỗi voucher chỉ dùng được 1 lần duy nhất!`)}`);
            }

            if (!v) {
                await releaseProcessingLocks();
                return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent(`Mã voucher ${upperCode} không hợp lệ hoặc không tồn tại!`)}`);
            }
            if (v.applicableTo === 'concession') {
                await releaseProcessingLocks();
                return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent(`Mã voucher ${upperCode} chỉ dành riêng cho Bắp Nước & Đồ Ăn, không áp dụng cho vé xem phim!`)}`);
            }
            if (v.expiryDate && new Date(v.expiryDate) < new Date()) {
                await releaseProcessingLocks();
                return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent(`Mã voucher ${upperCode} đã hết hạn sử dụng!`)}`);
            }
            if (isFS) {
                const fsCheck = await validateFlashSaleActive(v, upperCode);
                if (!fsCheck.valid) {
                    await releaseProcessingLocks();
                    return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent(fsCheck.message)}`);
                }
                v.salePrice = fsCheck.salePrice;
            }
            if (!isFS && expectedBaseTotal < (v.minOrderValue || 0)) {
                await releaseProcessingLocks();
                return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent(`Đơn hàng tối thiểu để áp dụng mã ${upperCode} là ${v.minOrderValue.toLocaleString('vi-VN')}đ`)}`);
            }

            appliedDiscount = computeVoucherDiscount(v, expectedBaseTotal, calculatedSeatPrice);
            validVoucherCode = upperCode;
            if (v._id) {
                voucherToRemoveId = v._id;
                if (upperCode.startsWith('VCH') || upperCode.startsWith('BDAY')) {
                    await Voucher.deleteOne({ _id: v._id });
                }
            }
        }

        const verifiedTotalPrice = Math.max(0, expectedBaseTotal - appliedDiscount);
        const grossOrderValue = expectedBaseTotal;
        const finalDiscountAmount = appliedDiscount;

        const movieDocForTicket = await Movie.findById(phimId).select('title showtimes').lean().catch(() => null);
        let matchedRoom = 'Phòng 1';
        if (movieDocForTicket && Array.isArray(movieDocForTicket.showtimes)) {
            const stMatch = movieDocForTicket.showtimes.find(st =>
                st.cinema === selectedCinema &&
                st.date === (showDate || new Date().toISOString().split('T')[0]) &&
                Array.isArray(st.times) && st.times.includes(showTime || '19:30')
            ) || movieDocForTicket.showtimes.find(st => st.cinema === selectedCinema);
            if (stMatch && stMatch.room) matchedRoom = stMatch.room;
        }

        let savedTicket;
        try {
            savedTicket = await new Ticket({
                orderType: 'movie',
                user: req.session.user._id,
                movie: phimId,
                movieTitle: (movieDocForTicket && movieDocForTicket.title) ? movieDocForTicket.title : '',
                cinema: selectedCinema,
                room: matchedRoom,
                showDate: showDate || new Date().toISOString().split('T')[0],
                showTime: showTime || '19:30',
                seats: seatList,
                hasCombo: Boolean(comboDetails && comboDetails.trim()),
                bookerName: (userInDb && userInDb.hoTen) || (req.session.user && req.session.user.hoTen) || '',
                bookerPhone: (userInDb && userInDb.soDienThoai) || (req.session.user && req.session.user.soDienThoai) || '',
                bookerEmail: (userInDb && userInDb.email) || (req.session.user && req.session.user.email) || '',
                comboDetails: comboDetails || '',
                comboTotal: safeComboTotal,
                originalPrice: grossOrderValue,
                discountAmount: finalDiscountAmount,
                voucherCode: validVoucherCode,
                totalPrice: verifiedTotalPrice,
                paymentMethod: payment_method || 'vietqr'
            }).save();
        } catch (saveErr) {
            await releaseProcessingLocks();
            if (saveErr && saveErr.code === 11000) {
                return res.redirect(`/dat-ve/${phimId}?error=${encodeURIComponent('Rất tiếc! Một trong các ghế bạn chọn vừa được khách hàng khác thanh toán trước.')}`);
            }
            throw saveErr;
        }

        // Chỉ xóa SeatLock SAU KHI Ticket đã lưu thành công vào DB
        await SeatLock.deleteMany({ _id: { $in: claimedLocks.map(l => l._id) } }).catch(() => {});
        emitSeatUpdate(req, phimId, selectedCinema, showDate, showTime);

        // Cập nhật User nguyên tử: gỡ voucher khỏi ví, ghi nhận mã đã dùng, và CỘNG ĐIỂM THƯỞNG
        const earnedPoints = Math.floor(verifiedTotalPrice / 1000);

        if (userInDb) {
            const userUpdate = {};
            if (earnedPoints > 0) userUpdate.$inc = { diemTichLuy: earnedPoints };
            if (validVoucherCode) userUpdate.$addToSet = { usedVouchers: validVoucherCode };
            if (voucherToRemoveId) userUpdate.$pull = { vouchers: voucherToRemoveId };
            const pushObj = {
                notifications: {
                    title: 'Đặt vé thành công',
                    message: `Vé ${(movieDocForTicket && movieDocForTicket.title) || ''} (${seatList.join(', ')}) đã được xác nhận.`,
                    link: `/ve/${savedTicket._id}`
                }
            };
            if (earnedPoints > 0) {
                pushObj.pointHistory = {
                    type: 'earn',
                    points: earnedPoints,
                    description: `Đặt vé ${(movieDocForTicket && movieDocForTicket.title) || 'phim'}`
                };
            }
            userUpdate.$push = pushObj;

            let updatedUser = userInDb;
            if (Object.keys(userUpdate).length > 0) {
                updatedUser = await User.findByIdAndUpdate(req.session.user._id, userUpdate, { new: true });
            }
            if (updatedUser && earnedPoints > 0) {
                const pts = updatedUser.diemTichLuy || 0;
                const newTier = pts >= 1000 ? 'KimCuong' : (pts >= 600 ? 'Vang' : (pts >= 300 ? 'Bac' : 'Dong'));
                if (updatedUser.hangHoiVien !== newTier) {
                    updatedUser = await User.findByIdAndUpdate(updatedUser._id, { $set: { hangHoiVien: newTier } }, { new: true });
                }
            }
            if (updatedUser) {
                req.session.user = updatedUser;
                await new Promise((resolve) => req.session.save(resolve));
            }
        }

        // Gửi email xác nhận vé điện tử (bất đồng bộ, không chặn chuyển hướng)
        if (userInDb && userInDb.email) {
            const movieDoc = await Movie.findById(phimId).select('title').lean().catch(() => null);
            sendTicketConfirmationEmail(
                userInDb.email,
                userInDb.hoTen || 'Quý khách',
                savedTicket,
                (movieDoc && movieDoc.title) || 'Vé xem phim CineGo'
            ).catch(err => console.warn('Gửi email xác nhận vé thất bại:', err.message));
        }

        // Chuyển hướng trực tiếp đến trang Thẻ Vé Điện Tử có mã QR CineGo Pass
        res.redirect(`/ve/${savedTicket._id}`);
    } catch (error) { 
        console.error("Lỗi xác nhận thanh toán:", error);
        next(error); 
    }
});

// [MỚI] THẺ VÉ ĐIỆN TỬ CÓ MÃ QR CINEGO PASS
router.get(['/ve/:id', '/ve-dien-tu/:id'], checkLogin, async (req, res, next) => {
    try {
        if (!isValidObjectId(req.params.id)) {
            return res.status(404).render('404', { title: '404 — Không Tìm Thấy Vé' });
        }
        let ticket = await Ticket.findById(req.params.id).populate('movie').populate('user');
        if (!ticket) {
            const foodOrder = await FoodOrder.findById(req.params.id).populate('user').lean();
            if (!foodOrder) {
                return res.status(404).render('404', { title: '404 — Không Tìm Thấy Vé' });
            }
            ticket = {
                ...foodOrder,
                orderType: 'concession',
                movie: null,
                movieTitle: 'Đơn Bắp Nước F&B',
                room: 'Quầy F&B',
                showDate: foodOrder.pickupDate,
                showTime: 'Fast-Track',
                seats: ['Quầy F&B']
            };
        }
        // Kiểm tra quyền: Chỉ chính chủ mua vé hoặc Admin mới xem được vé điện tử
        const isOwner = ticket.user && ticket.user._id.toString() === req.session.user._id.toString();
        const isAdmin = req.session.user.vaiTro === 'admin';
        if (!isOwner && !isAdmin) {
            return res.redirect('/tai-khoan/ve-cua-toi');
        }
        res.render('trangve', { ticket, user: req.session.user, title: `Vé Điện Tử — ${ticket.movie ? ticket.movie.title : 'CineGo Pass'}` });
    } catch (error) { next(error); }
});

// [MỚI] CÁC ROUTE PHỤ TRỢ: HỒ SƠ RẠP, FLASH SALE, BÌNH PHẨM ĐIỆN ẢNH
router.get(['/he-thong-rap/:id', '/chi-tiet-rap/:id', '/rap/:id'], async (req, res) => {
    try {
        const movies = await Movie.find({ status: 'DangChieu' }).sort({ createdAt: -1 });
        res.render('trangchitietrap', { user: req.session.user || null, movies, title: 'Hồ Sơ Cụm Rạp — CineGo Quy Nhơn' });
    } catch (err) {
        res.render('trangchitietrap', { user: req.session.user || null, movies: [], title: 'Hồ Sơ Cụm Rạp — CineGo Quy Nhơn' });
    }
});

router.get('/flash-sale', async (req, res) => {
    try {
        const now = new Date();
        const activeSales = await FlashSale.find({
            isActive: true,
            startTime: { $lte: now },
            endTime: { $gte: now }
        }).populate('movie').lean();

        const upcomingSales = await FlashSale.find({
            isActive: true,
            startTime: { $gt: now }
        }).populate('movie').sort({ startTime: 1 }).lean();

        // Lấy thêm các Voucher Flash Sale được thiết lập theo khung giờ
        const activeVouchers = await Voucher.find({
            isFlashSale: true,
            flashStartTime: { $lte: now },
            flashEndTime: { $gte: now }
        }).lean();

        const upcomingVouchers = await Voucher.find({
            isFlashSale: true,
            flashStartTime: { $gt: now }
        }).sort({ flashStartTime: 1 }).lean();

        activeVouchers.forEach(v => {
            activeSales.push({
                _id: v._id,
                title: v.title,
                startTime: v.flashStartTime,
                endTime: v.flashEndTime,
                salePrice: v.discountType === 'fixed' ? v.discountValue : 19000,
                originalPrice: 95000,
                totalQuantity: v.maxQuantity || 50,
                claimedQuantity: v.claimedQuantity || 0,
                voucherCode: v.code,
                cinema: 'Tất cả các rạp Quy Nhơn',
                description: v.description || 'Voucher Flash Sale theo khung giờ giới hạn.',
                isVoucher: true
            });
        });

        upcomingVouchers.forEach(v => {
            upcomingSales.push({
                _id: v._id,
                title: v.title,
                startTime: v.flashStartTime,
                endTime: v.flashEndTime,
                salePrice: v.discountType === 'fixed' ? v.discountValue : 19000,
                originalPrice: 95000,
                totalQuantity: v.maxQuantity || 50,
                claimedQuantity: v.claimedQuantity || 0,
                voucherCode: v.code,
                cinema: 'Tất cả các rạp Quy Nhơn',
                description: v.description || 'Voucher Flash Sale theo khung giờ giới hạn.',
                isVoucher: true
            });
        });

        const userVoucherInfo = (req.session.user && req.session.user._id)
            ? await getAvailableMovieVouchersForUser(req.session.user._id)
            : { savedVouchers: [], usedVoucherCodes: [] };
        const savedVoucherCodes = (userVoucherInfo.savedVouchers || []).map(v => String(v.code || '').trim().toUpperCase()).filter(Boolean);

        // Kiểm tra theo từng đợt Flash Sale hiện tại (1 tài khoản / 1 vé trong mỗi đợt)
        const currentWaveUsedIds = [];
        if (req.session.user && req.session.user._id && activeSales.length > 0) {
            for (const s of activeSales) {
                const sCode = String(s.voucherCode || '').trim().toUpperCase();
                if (!sCode) continue;
                const usedInWave = await Ticket.exists({
                    user: req.session.user._id,
                    voucherCode: sCode,
                    createdAt: { $gte: new Date(s.startTime), $lte: new Date(s.endTime) }
                });
                if (usedInWave) currentWaveUsedIds.push(String(s._id));
            }
        }

        res.render('trangflashsale', {
            user: req.session.user || null,
            activeSales,
            upcomingSales,
            savedVoucherCodes,
            usedVoucherCodes: userVoucherInfo.usedVoucherCodes || [],
            currentWaveUsedIds,
            title: 'Khung Giờ Vàng Flash Sale — CineGo'
        });
    } catch (err) {
        res.render('trangflashsale', {
            user: req.session.user || null,
            activeSales: [],
            upcomingSales: [],
            title: 'Khung Giờ Vàng Flash Sale — CineGo'
        });
    }
});

// API Người Dùng Nhận Mã Ưu Đãi Flash Sale Vào Ví (Bắt buộc phải có tài khoản)
router.post('/api/nhan-flash-voucher', async (req, res) => {
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).json({
                success: false,
                requireLogin: true,
                message: 'Vui lòng đăng nhập tài khoản để lưu mã Flash Sale vào ví!'
            });
        }

        const { saleId } = req.body;
        if (!isValidObjectId(saleId)) return res.json({ success: false, message: 'Đợt Flash Sale không hợp lệ.' });
        
        const user = await User.findById(req.session.user._id);
        if (!user) {
            return res.status(401).json({
                success: false,
                requireLogin: true,
                message: 'Tài khoản không tồn tại hoặc phiên đăng nhập đã hết hạn!'
            });
        }
        if (!user.vouchers) user.vouchers = [];

        let sale = await FlashSale.findById(saleId);
        let targetVoucher = null;
        const now = new Date();

        if (sale) {
            if (!sale.isActive) return res.json({ success: false, message: 'Đợt Flash Sale này không khả dụng.' });
            if (now < sale.startTime || now > sale.endTime) {
                return res.json({ success: false, message: 'Khung giờ Flash Sale chưa bắt đầu hoặc đã kết thúc.' });
            }
            if (sale.claimedQuantity >= sale.totalQuantity) {
                return res.json({ success: false, message: 'Rất tiếc! Số lượng vé trong khung giờ Flash Sale này đã được săn hết.' });
            }

            // Tự động tạo hoặc đồng bộ voucher Flash Sale trong bảng Voucher nếu chưa có
            targetVoucher = await Voucher.findOne({ code: sale.voucherCode });
            if (!targetVoucher) {
                targetVoucher = await Voucher.create({
                    code: sale.voucherCode,
                    title: sale.title || 'Vé Xem Phim Flash Sale 19.000đ',
                    discountType: 'fixed',
                    discountValue: Math.max(0, (sale.originalPrice || 95000) - (sale.salePrice || 19000)),
                    minOrderValue: 0,
                    maxDiscountValue: 0,
                    expiryDate: sale.endTime,
                    applicableTo: 'movie',
                    isFlashSale: true
                });
            } else {
                targetVoucher.minOrderValue = 0;
                targetVoucher.isFlashSale = true;
                targetVoucher.applicableTo = 'movie';
                if (!targetVoucher.expiryDate || new Date(targetVoucher.expiryDate) < new Date(sale.endTime)) {
                    targetVoucher.expiryDate = sale.endTime;
                }
                await targetVoucher.save();
            }

            // Kiểm tra xem người dùng đã sử dụng hoặc đã lưu mã này chưa (1 tài khoản chỉ 1 lần/đợt)
            const upperTargetCode = targetVoucher.code.trim().toUpperCase();
            const alreadyUsed = (Array.isArray(user.usedVouchers) && user.usedVouchers.includes(upperTargetCode))
                || await Ticket.exists({ user: user._id, voucherCode: upperTargetCode });
            if (alreadyUsed) {
                return res.json({
                    success: false,
                    message: `Bạn đã sử dụng mã ${upperTargetCode} trong đợt Flash Sale này rồi! Mỗi tài khoản chỉ được lưu và dùng 1 lần.`
                });
            }
            if (user.vouchers.some(vId => vId.toString() === targetVoucher._id.toString())) {
                return res.json({
                    success: false,
                    message: `Mã ${targetVoucher.code} đã có trong ví của bạn rồi! Hãy áp dụng khi đặt vé.`
                });
            }

            // Cập nhật nguyên tử để tránh phát lố số lượng khi nhiều người săn cùng lúc
            const claimedSale = await FlashSale.findOneAndUpdate(
                {
                    _id: sale._id,
                    isActive: true,
                    startTime: { $lte: now },
                    endTime: { $gte: now },
                    $expr: { $lt: ['$claimedQuantity', '$totalQuantity'] }
                },
                { $inc: { claimedQuantity: 1 } },
                { new: true }
            );
            if (!claimedSale) {
                return res.json({ success: false, message: 'Rất tiếc! Số lượng vé trong khung giờ Flash Sale này đã được săn hết.' });
            }
        } else {
            // Kiểm tra xem có phải là Voucher Flash Sale không
            targetVoucher = await Voucher.findById(saleId);
            if (!targetVoucher || !targetVoucher.isFlashSale) {
                return res.json({ success: false, message: 'Không tìm thấy chiến dịch Flash Sale tương ứng.' });
            }
            targetVoucher.minOrderValue = 0;
            targetVoucher.applicableTo = 'movie';
            await targetVoucher.save().catch(() => {});

            if (targetVoucher.flashStartTime && now < targetVoucher.flashStartTime) {
                return res.json({ success: false, message: 'Khung giờ Flash Sale của voucher này chưa bắt đầu.' });
            }
            if (targetVoucher.flashEndTime && now > targetVoucher.flashEndTime) {
                return res.json({ success: false, message: 'Khung giờ Flash Sale của voucher này đã kết thúc.' });
            }
            const maxL = targetVoucher.maxQuantity || 50;
            if ((targetVoucher.claimedQuantity || 0) >= maxL) {
                return res.json({ success: false, message: 'Rất tiếc! Số lượng voucher Flash Sale trong khung giờ đã được lưu hết.' });
            }

            // Kiểm tra xem người dùng đã sử dụng hoặc đã lưu mã này chưa (1 tài khoản chỉ 1 lần/đợt)
            const upperTargetCode = targetVoucher.code.trim().toUpperCase();
            const alreadyUsed = (Array.isArray(user.usedVouchers) && user.usedVouchers.includes(upperTargetCode))
                || await Ticket.exists({ user: user._id, voucherCode: upperTargetCode });
            if (alreadyUsed) {
                return res.json({
                    success: false,
                    message: `Bạn đã sử dụng mã ${upperTargetCode} trong đợt Flash Sale này rồi! Mỗi tài khoản chỉ được lưu và dùng 1 lần.`
                });
            }
            if (user.vouchers.some(vId => vId.toString() === targetVoucher._id.toString())) {
                return res.json({
                    success: false,
                    message: `Mã ${targetVoucher.code} đã có trong ví của bạn rồi! Hãy áp dụng khi thanh toán.`
                });
            }

            const claimedVoucher = await Voucher.findOneAndUpdate(
                {
                    _id: targetVoucher._id,
                    isFlashSale: true,
                    $expr: { $lt: [{ $ifNull: ['$claimedQuantity', 0] }, { $ifNull: ['$maxQuantity', 50] }] }
                },
                { $inc: { claimedQuantity: 1 } },
                { new: true }
            );
            if (!claimedVoucher) {
                return res.json({ success: false, message: 'Rất tiếc! Số lượng voucher Flash Sale trong khung giờ đã được lưu hết.' });
            }
        }

        // Lưu voucher vào tài khoản của khách hàng (atomic $addToSet)
        const updatedUser = await User.findOneAndUpdate(
            { _id: user._id, vouchers: { $ne: targetVoucher._id } },
            { $addToSet: { vouchers: targetVoucher._id } },
            { new: true }
        );
        if (!updatedUser) {
            if (sale) await FlashSale.updateOne({ _id: sale._id }, { $inc: { claimedQuantity: -1 } }).catch(() => {});
            else await Voucher.updateOne({ _id: targetVoucher._id }, { $inc: { claimedQuantity: -1 } }).catch(() => {});
            return res.json({ success: false, message: `Mã ${targetVoucher.code} đã có trong ví của bạn rồi!` });
        }
        req.session.user.vouchers = updatedUser.vouchers;

        res.json({ 
            success: true, 
            message: `Bạn đã lưu mã Flash Sale ${targetVoucher.code} vào ví thành công! Hãy kiểm tra ví để áp dụng khi đặt vé.` 
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Lỗi hệ thống: ' + err.message });
    }
});

router.get('/danh-gia', (req, res) => {
    res.render('trangdanhgia', { user: req.session.user || null, title: 'Bình Phẩm & Đánh Giá Điện Ảnh — CineGo' });
});

// [ĐÃ SỬA] API Kiểm tra Voucher (Chống tái sử dụng voucher 1 lần, phân biệt voucher Phim vs Bắp Nước)
router.post('/api/kiem-tra-voucher', async (req, res) => {
    try {
        if (!req.session || !req.session.user) {
            return res.json({ success: false, requireLogin: true, message: "Vui lòng đăng nhập tài khoản để áp dụng mã ưu đãi/voucher!" });
        }
        const { code, currentTotal, orderType } = req.body;
        const upperCode = (code || '').trim().toUpperCase();
        if (!upperCode) return res.json({ success: false, message: "Vui lòng nhập mã voucher!" });

        let v = await Voucher.findOne({ code: upperCode });
        let isFS = Boolean(v && (v.isFlashSale || upperCode === 'FLASH19K' || upperCode.startsWith('FLASH')));
        if (!v) {
            const fs = await FlashSale.findOne({ voucherCode: upperCode }).sort({ endTime: -1 }).lean();
            if (fs) {
                isFS = true;
                v = {
                    code: fs.voucherCode,
                    title: fs.title,
                    discountType: 'fixed',
                    discountValue: Math.max(0, (fs.originalPrice || 95000) - (fs.salePrice || 19000)),
                    salePrice: fs.salePrice || 19000,
                    minOrderValue: 0,
                    expiryDate: fs.endTime,
                    flashStartTime: fs.startTime,
                    flashEndTime: fs.endTime,
                    isFlashSale: true,
                    applicableTo: 'movie'
                };
            } else if (upperCode === 'CINEGO50K') {
                v = { code: 'CINEGO50K', title: 'Voucher CineGo 50.000đ', discountType: 'fixed', discountValue: 50000, minOrderValue: 0, applicableTo: 'all' };
            } else if (upperCode === 'CHAOBANMOI') {
                v = { code: 'CHAOBANMOI', title: 'Ưu đãi Chào Bạn Mới 20.000đ', discountType: 'fixed', discountValue: 20000, minOrderValue: 0, applicableTo: 'all' };
            } else if (upperCode === 'VIP20') {
                v = { code: 'VIP20', title: 'Giảm 20% Cho Thành Viên', discountType: 'percentage', discountValue: 20, minOrderValue: 0, applicableTo: 'all' };
            } else {
                return res.json({ success: false, message: "Mã voucher không tồn tại!" });
            }
        }

        if (isFS) {
            v.isFlashSale = true;
            v.minOrderValue = 0;
            v.applicableTo = 'movie';
        }

        if (v.expiryDate && new Date(v.expiryDate) < new Date()) {
            return res.json({ success: false, message: "Mã voucher này đã hết hạn sử dụng!" });
        }
        if (isFS) {
            const fsCheck = await validateFlashSaleActive(v, upperCode);
            if (!fsCheck.valid) {
                return res.json({ success: false, message: fsCheck.message });
            }
            v.salePrice = fsCheck.salePrice;
        }
        
        // Phân biệt voucher dành riêng cho Vé Xem Phim hoặc Bắp Nước
        const curType = orderType || 'movie';
        if (v.applicableTo === 'movie' && curType === 'concession') {
            return res.json({ success: false, message: "Voucher này chỉ áp dụng cho Vé xem phim, không áp dụng cho đơn bắp nước!" });
        }
        if (v.applicableTo === 'concession' && curType === 'movie') {
            return res.json({ success: false, message: "Voucher này chỉ áp dụng cho Bắp nước & Ẩm thực, không áp dụng cho vé xem phim!" });
        }

        // Kiểm tra xem người dùng hiện tại đã dùng mã voucher này chưa
        if (req.session.user && req.session.user._id) {
            const userInDb = await User.findById(req.session.user._id);
            const hasUsed = userInDb && Array.isArray(userInDb.usedVouchers) && userInDb.usedVouchers.includes(upperCode);
            const hasTicket = await Ticket.exists({
                user: req.session.user._id,
                voucherCode: upperCode
            });
            if (hasUsed || hasTicket) {
                return res.json({ success: false, message: "Bạn đã sử dụng mã voucher này rồi! Mỗi voucher chỉ dùng được 1 lần." });
            }
        }

        const totalNum = Number(currentTotal) || 0;
        const seatTotalNum = typeof req.body.seatTotal === 'number' ? Number(req.body.seatTotal) : totalNum;
        if (!isFS && totalNum < (v.minOrderValue || 0)) {
            return res.json({ success: false, message: `Đơn tối thiểu để áp dụng mã này là ${v.minOrderValue.toLocaleString('vi-VN')}đ` });
        }

        const calculatedDiscount = computeVoucherDiscount(v, totalNum, seatTotalNum);

        res.json({ 
            success: true, 
            code: v.code,
            applicableTo: v.applicableTo || 'all',
            discountType: isFS ? 'fixed' : v.discountType, 
            discountValue: calculatedDiscount, 
            isFlashSale: isFS,
            salePrice: Number(v.salePrice) || 19000,
            maxDiscountValue: v.maxDiscountValue || 0, 
            message: isFS 
                ? `Áp dụng mã Flash Sale ${v.code} thành công! Vé xem phim giảm chỉ còn 19.000đ.` 
                : `Áp dụng mã ${v.code} (${v.applicableTo === 'concession' ? 'Bắp Nước' : (v.applicableTo === 'movie' ? 'Vé Phim' : 'Tất Cả')}) thành công!` 
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: "Lỗi hệ thống khi kiểm tra voucher" }); 
    }
});

// [MỚI] API ĐÁNH GIÁ PHIM (BẮT BUỘC ĐÃ MUA VÉ XEM PHIM)
router.post('/api/danh-gia', async (req, res) => {
    try {
        if (!req.session || !req.session.user) {
            return res.status(401).json({ success: false, message: 'Vui lòng đăng nhập để gửi đánh giá phim!' });
        }
        const { movieId, rating, comment } = req.body;
        if (!movieId || !isValidObjectId(movieId)) {
            return res.status(400).json({ success: false, message: 'Mã phim không hợp lệ!' });
        }
        if (!comment || !comment.trim()) {
            return res.status(400).json({ success: false, message: 'Vui lòng nhập nội dung đánh giá/bình phẩm!' });
        }

        // BẮT BUỘC: Khách hàng phải có vé xem phim này thì mới được đánh giá sau khi xem
        const ticket = await Ticket.findOne({ user: req.session.user._id, movie: movieId });
        if (!ticket) {
            return res.status(403).json({ 
                success: false, 
                message: 'Chính sách CineGo: Bạn cần mua vé xem phim này trước thì mới có thể gửi đánh giá & bình phẩm!' 
            });
        }

        const existingReview = await Review.findOne({ user: req.session.user._id, movie: movieId });
        if (existingReview) {
            existingReview.rating = Math.min(5, Math.max(1, Number(rating) || 5));
            existingReview.comment = comment.trim();
            await existingReview.save();
            return res.json({ success: true, message: 'Đã cập nhật bài đánh giá của bạn thành công!' });
        }

        await Review.create({
            movie: movieId,
            user: req.session.user._id,
            ticket: ticket._id,
            rating: Math.min(5, Math.max(1, Number(rating) || 5)),
            comment: comment.trim(),
            isVerifiedViewer: true
        });

        res.json({ success: true, message: 'Cảm ơn bạn! Đánh giá của bạn đã được xuất bản công khai.' });
    } catch (err) {
        console.error('Lỗi gửi đánh giá:', err);
        res.status(500).json({ success: false, message: 'Lỗi hệ thống khi gửi đánh giá: ' + err.message });
    }
});

// [MỚI] API LƯU VOUCHER VÀO VÍ CÁ NHÂN CỦA KHÁCH HÀNG
router.post('/api/luu-voucher', async (req, res) => {
    try {
        if (!req.session.user || !req.session.user._id) {
            return res.status(401).json({ success: false, message: "Vui lòng đăng nhập để lưu mã ưu đãi vào ví cá nhân!" });
        }

        const { code, voucherId } = req.body;
        let voucher = null;
        if (voucherId && isValidObjectId(voucherId)) {
            voucher = await Voucher.findById(voucherId);
        } else if (code) {
            voucher = await Voucher.findOne({ code: code.trim().toUpperCase() });
        }

        if (!voucher) {
            return res.status(404).json({ success: false, message: "Mã khuyến mãi không tồn tại trên hệ thống!" });
        }

        if (voucher.isReward) {
            return res.status(400).json({ success: false, message: "Mã ưu đãi này chỉ dành cho đổi điểm thưởng thành viên, không thể lưu trực tiếp!" });
        }

        // Kiểm tra ràng buộc khung giờ & số lượng giới hạn nếu là Voucher Flash Sale
        if (voucher.isFlashSale) {
            const now = new Date();
            if (voucher.flashStartTime && now < voucher.flashStartTime) {
                const sStr = voucher.flashStartTime.toLocaleTimeString('vi-VN', {hour: '2-digit', minute: '2-digit'});
                return res.json({ success: false, message: `Voucher Flash Sale này chưa bắt đầu mở lưu (Mở lúc ${sStr})!` });
            }
            if (voucher.flashEndTime && now > voucher.flashEndTime) {
                return res.json({ success: false, message: "Khung giờ Flash Sale của voucher này đã kết thúc!" });
            }
            const maxL = voucher.maxQuantity || 50;
            const claimed = voucher.claimedQuantity || 0;
            if (claimed >= maxL) {
                return res.json({ success: false, message: `Rất tiếc! Số lượng voucher Flash Sale trong khung giờ này đã được lưu hết (${maxL}/${maxL})!` });
            }
        }

        if (voucher.expiryDate && new Date(voucher.expiryDate) < new Date()) {
            return res.json({ success: false, message: "Mã khuyến mãi này đã hết hạn sử dụng!" });
        }

        const user = await User.findById(req.session.user._id);
        if (!user) {
            return res.status(404).json({ success: false, message: "Không tìm thấy thông tin tài khoản!" });
        }

        if (!user.vouchers) user.vouchers = [];

        const upperVoucherCode = voucher.code.trim().toUpperCase();
        const alreadyUsed = (Array.isArray(user.usedVouchers) && user.usedVouchers.includes(upperVoucherCode))
            || await Ticket.exists({ user: user._id, voucherCode: upperVoucherCode });
        if (alreadyUsed) {
            return res.json({ success: false, message: `Bạn đã sử dụng mã ${upperVoucherCode} rồi! Mỗi tài khoản chỉ được lưu và dùng 1 lần.` });
        }

        // Kiểm tra xem đã lưu voucher này chưa
        const isAlreadySaved = user.vouchers.some(vId => vId.toString() === voucher._id.toString());
        if (isAlreadySaved) {
            return res.json({ success: false, message: `Mã ${voucher.code} đã có trong ví của bạn rồi!` });
        }

        user.vouchers.push(voucher._id);
        await user.save();
        req.session.user.vouchers = user.vouchers;

        if (voucher.isFlashSale) {
            voucher.claimedQuantity = (voucher.claimedQuantity || 0) + 1;
            await voucher.save();
        }

        res.json({ 
            success: true, 
            message: `Đã lưu mã ${voucher.code} vào ví cá nhân thành công!`,
            voucher: {
                _id: voucher._id,
                code: voucher.code,
                title: voucher.title,
                discountType: voucher.discountType,
                discountValue: voucher.discountValue
            }
        });
    } catch (error) {
        console.error("Lỗi lưu voucher vào ví:", error);
        res.status(500).json({ success: false, message: "Lỗi hệ thống khi lưu voucher: " + error.message });
    }
});

// [MỚI] API BỎ LƯU VOUCHER KHỎI VÍ
router.post('/api/xoa-voucher-vi', async (req, res) => {
    try {
        if (!req.session.user || !req.session.user._id) {
            return res.status(401).json({ success: false, message: "Vui lòng đăng nhập!" });
        }

        const { voucherId, code } = req.body;
        const user = await User.findById(req.session.user._id);
        if (!user) {
            return res.status(404).json({ success: false, message: "Tài khoản không tồn tại!" });
        }

        if (!user.vouchers || user.vouchers.length === 0) {
            return res.json({ success: true, message: "Ví hiện không có mã này." });
        }

        let targetId = voucherId;
        if (!targetId && code) {
            const v = await Voucher.findOne({ code: code.trim().toUpperCase() });
            if (v) targetId = v._id.toString();
        }

        if (targetId) {
            user.vouchers = user.vouchers.filter(id => id.toString() !== targetId.toString());
            await user.save();
            req.session.user.vouchers = user.vouchers;
        }

        res.json({ success: true, message: "Đã bỏ lưu voucher khỏi ví thành công!" });
    } catch (error) {
        console.error("Lỗi bỏ lưu voucher:", error);
        res.status(500).json({ success: false, message: "Lỗi khi bỏ lưu voucher: " + error.message });
    }
});

// [MỚI - GIAI ĐOẠN 4] Kiểm tra ghế đã bán và ghế đang giữ bằng MongoDB TTL (Phòng thủ CastError)
router.get('/api/ghe-da-dat', async (req, res) => {
    try {
        const { movieId, showDate, showTime, cinema, userId } = req.query; 
        if (movieId && !isValidObjectId(movieId)) {
            return res.json({ bookedSeats: [], tempLocked: [] });
        }
        const cinemaRegex = cinema ? new RegExp(cinema.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
        const ticketQuery = { movie: movieId, showDate, showTime };
        if (cinemaRegex) ticketQuery.cinema = cinemaRegex;
        const tickets = await Ticket.find(ticketQuery);

        let bookedSeats = [];
        tickets.forEach(t => {
            if (Array.isArray(t.seats)) {
                t.seats.forEach(s => {
                    if (typeof s === 'string' && s.includes(',')) {
                        s.split(',').forEach(sub => {
                            const trimmed = sub.trim();
                            if (trimmed) bookedSeats.push(trimmed);
                        });
                    } else if (s && typeof s === 'string') {
                        bookedSeats.push(s.trim());
                    }
                });
            } else if (typeof t.seats === 'string') {
                t.seats.split(',').forEach(sub => {
                    const trimmed = sub.trim();
                    if (trimmed) bookedSeats.push(trimmed);
                });
            }
        });
        bookedSeats = [...new Set(bookedSeats)];

        // Tự động giải phóng toàn bộ các ghế giữ đã quá hạn 5 phút trong MongoDB
        const lockThreshold = new Date(Date.now() - SEAT_HOLD_TIMEOUT_MS);
        await SeatLock.deleteMany({ createdAt: { $lt: lockThreshold } });

        // Lấy ID người dùng từ session hiện tại
        const currentUserId = req.session.user && req.session.user._id 
            ? req.session.user._id.toString() 
            : (userId || 'guest');

        const lockQuery = { 
            movieId, 
            showDate, 
            showTime,
            createdAt: { $gte: lockThreshold }
        };
        if (cinemaRegex) lockQuery.cinema = cinemaRegex;
        // Loại trừ ghế của chính người dùng hiện tại để họ không bao giờ bị chặn bởi chính mình khi reload/quay lại
        if (currentUserId && currentUserId !== 'guest') {
            lockQuery.userId = { $ne: currentUserId };
        } else if (userId) {
            lockQuery.userId = { $ne: userId };
        }
        const activeLocks = await SeatLock.find(lockQuery);
        const tempLocked = [...new Set(activeLocks.map(l => (l.seat ? l.seat.trim() : '')).filter(Boolean))];

        res.json({ bookedSeats, tempLocked });
    } catch (error) { 
        res.status(500).json({ error: "Lỗi tải sơ đồ ghế" }); 
    }
});

// [MỚI] API NHỊP TIM (HEARTBEAT) DUY TRÌ GIỮ GHẾ KHI KHÁCH ĐANG Ở TRANG THANH TOÁN
// Cứ 15s gửi ping một lần để gia hạn thêm 45s. Nếu khách mất mạng, tắt máy hoặc kill app -> sau 45s ghế tự nhả ngay!
router.post('/api/heartbeat-giu-ghe', async (req, res) => {
    try {
        let body = req.body;
        if (typeof body === 'string') {
            try { body = JSON.parse(body); } catch(e) { body = {}; }
        }
        let { movieId, cinema, showDate, showTime, seats } = body || {};
        const currentUserId = req.session.user && req.session.user._id ? req.session.user._id.toString() : 'guest';
        const seatList = Array.isArray(seats)
            ? seats
            : (typeof seats === 'string' ? seats.split(',').map(s => s.trim()).filter(Boolean) : []);

        if (movieId && showDate && showTime && seatList.length > 0) {
            const filter = {
                movieId,
                showDate,
                showTime,
                seat: { $in: seatList }
            };
            if (cinema) {
                const escaped = escapeRegex(cinema);
                filter.cinema = { $regex: new RegExp(`^${escaped}$`, 'i') };
            }
            if (currentUserId && currentUserId !== 'guest') {
                filter.userId = currentUserId;
            }

            // Gia hạn thời hạn giữ ghế thêm 45s
            await SeatLock.updateMany(filter, { $set: { createdAt: new Date() } });
            return res.json({ success: true, refreshed: true });
        }
        res.json({ success: false, message: 'Dữ liệu không hợp lệ' });
    } catch(err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

function buildShowtimeRoomKey(movieId, cinema, showDate, showTime) {
    return `${String(movieId || '')}|${String(cinema || '').trim().toLowerCase()}|${String(showDate || '')}|${String(showTime || '')}`;
}

function emitSeatUpdate(req, movieId, cinema, showDate, showTime) {
    try {
        const io = req.app && req.app.get('io');
        if (io && movieId && cinema && showDate && showTime) {
            io.to(buildShowtimeRoomKey(movieId, cinema, showDate, showTime)).emit('seat-updated', {
                movieId: String(movieId),
                cinema,
                showDate,
                showTime
            });
        }
    } catch (_) {}
}

// [MỚI] API GIỮ/NHẢ GHẾ REAL-TIME KHI CLICK CHỌN GHẾ TRÊN SƠ ĐỒ
router.post('/api/chon-ghe-realtime', async (req, res) => {
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.json({ success: false, guest: true });
        }
        const { movieId, cinema, showDate, showTime, seat, action } = req.body || {};
        if (!movieId || !cinema || !showDate || !showTime || !seat) {
            return res.status(400).json({ success: false });
        }
        const userId = req.session.user._id.toString();
        if (action === 'release') {
            await SeatLock.deleteOne({ movieId, cinema, showDate, showTime, seat, userId });
        } else {
            const existsTicket = await Ticket.exists({ movie: movieId, cinema, showDate, showTime, seats: seat });
            if (existsTicket) {
                return res.status(409).json({ success: false, message: 'Ghế đã bán' });
            }
            const existingLock = await SeatLock.findOne({ movieId, cinema, showDate, showTime, seat });
            if (existingLock && existingLock.userId && existingLock.userId.toString() !== userId) {
                return res.status(409).json({ success: false, message: 'Ghế đang có người khác giữ' });
            }
            await SeatLock.findOneAndUpdate(
                { movieId, cinema, showDate, showTime, seat },
                { $set: { userId, createdAt: new Date() }, $inc: { version: 1 } },
                { upsert: true, new: true }
            );
        }
        emitSeatUpdate(req, movieId, cinema, showDate, showTime);
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// [MỚI] API GIẢI PHÓNG GHẾ GIỮ CHỖ TỨC THÌ (Chỉ chính chủ phiên đăng nhập mới được hủy khóa ghế của mình)
router.post('/api/huy-giu-ghe', checkLogin, async (req, res) => {
    try {
        let body = req.body;
        if (typeof body === 'string') {
            try { body = JSON.parse(body); } catch(e) { body = {}; }
        }
        let { movieId, cinema, showDate, showTime, seats } = body || {};

        const seatList = Array.isArray(seats)
            ? seats
            : (typeof seats === 'string' ? seats.split(',').map(s => s.trim()).filter(Boolean) : []);

        if (!movieId || seatList.length === 0) {
            return res.status(400).json({ success: false, message: 'Thiếu thông tin suất chiếu hoặc ghế cần hủy giữ.' });
        }

        const filter = {
            movieId,
            userId: req.session.user._id.toString(),
            seat: { $in: seatList }
        };
        if (cinema) {
            const escaped = escapeRegex(cinema);
            filter.cinema = { $regex: new RegExp(`^${escaped}$`, 'i') };
        }
        if (showDate) filter.showDate = showDate;
        if (showTime) filter.showTime = showTime;

        const result = await SeatLock.deleteMany(filter);
        emitSeatUpdate(req, movieId, cinema, showDate, showTime);
        res.json({ success: true, released: result.deletedCount });
    } catch (error) {
        console.error("Lỗi giải phóng giữ ghế:", error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// [MỚI] API ĐẶT BẮP NƯỚC RIÊNG LẺ (CONCESSIONS FAST-TRACK CÓ ÁP DỤNG VOUCHER)
router.post('/api/dat-bap-nuoc', async (req, res) => {
    try {
        if (!req.session || !req.session.user) {
            return res.status(401).json({ 
                success: false, 
                requireLogin: true, 
                error: 'Vui lòng đăng nhập tài khoản CineGo để thanh toán đơn bắp nước!' 
            });
        }
        const { cinema, comboDetails, voucherCode, paymentMethod } = req.body;
        const currentCinema = cinema || 'CGV Kim Cúc Plaza';
        const allowedPm = ['vietqr', 'momo', 'zalopay', 'atm'];
        const chosenPayment = allowedPm.includes(String(paymentMethod || '').toLowerCase()) ? String(paymentMethod).toLowerCase() : 'vietqr';
        const userId = req.session.user._id;

        const activeCombos = await FoodCombo.find({ isActive: true }).lean();
        const origPrice = calculateCombosTotal(comboDetails, activeCombos);
        if (origPrice <= 0) {
            return res.status(400).json({ success: false, error: 'Đơn bắp nước không hợp lệ hoặc chưa chọn combo nào!' });
        }

        let discount = 0;
        let validVoucherCode = '';
        if (voucherCode && voucherCode.trim()) {
            const upperCode = voucherCode.trim().toUpperCase();
            let vCheck = await Voucher.findOne({ code: upperCode });
            if (!vCheck) {
                if (upperCode === 'CINEGO50K') vCheck = { code: 'CINEGO50K', discountType: 'fixed', discountValue: 50000, minOrderValue: 0, applicableTo: 'all' };
                else if (upperCode === 'CHAOBANMOI') vCheck = { code: 'CHAOBANMOI', discountType: 'fixed', discountValue: 20000, minOrderValue: 0, applicableTo: 'all' };
                else if (upperCode === 'VIP20') vCheck = { code: 'VIP20', discountType: 'percentage', discountValue: 20, minOrderValue: 0, applicableTo: 'all' };
            }
            const userInDb = await User.findById(userId);
            const hasUsed = (userInDb && Array.isArray(userInDb.usedVouchers) && userInDb.usedVouchers.includes(upperCode))
                || await Ticket.exists({ user: userId, voucherCode: upperCode });

            if (hasUsed) {
                return res.status(400).json({ success: false, error: `Mã voucher ${upperCode} đã được bạn sử dụng trước đó!` });
            }
            if (!vCheck) {
                return res.status(400).json({ success: false, error: `Mã voucher ${upperCode} không tồn tại!` });
            }
            if (vCheck.applicableTo === 'movie') {
                return res.status(400).json({ success: false, error: 'Mã voucher này chỉ dành riêng cho Vé xem phim, không áp dụng cho đơn bắp nước!' });
            }
            if (vCheck.expiryDate && new Date(vCheck.expiryDate) < new Date()) {
                return res.status(400).json({ success: false, error: `Mã voucher ${upperCode} đã hết hạn sử dụng!` });
            }
            if (origPrice < (vCheck.minOrderValue || 0)) {
                return res.status(400).json({ success: false, error: `Đơn tối thiểu để áp dụng mã này là ${vCheck.minOrderValue.toLocaleString('vi-VN')}đ` });
            }
            discount = computeVoucherDiscount(vCheck, origPrice);
            validVoucherCode = upperCode;
        }
        const total = Math.max(0, origPrice - discount);

        const fbUser = userId ? await User.findById(userId).select('hoTen soDienThoai email').lean().catch(() => null) : null;
        const savedTicket = await new FoodOrder({
            user: userId,
            bookerName: (fbUser && fbUser.hoTen) || (req.session.user && req.session.user.hoTen) || '',
            bookerPhone: (fbUser && fbUser.soDienThoai) || (req.session.user && req.session.user.soDienThoai) || '',
            bookerEmail: (fbUser && fbUser.email) || (req.session.user && req.session.user.email) || '',
            cinema: currentCinema,
            pickupDate: new Date().toISOString().split('T')[0],
            comboDetails: comboDetails || 'Combo Bắp Nước Online',
            originalPrice: origPrice,
            discountAmount: discount,
            voucherCode: validVoucherCode,
            totalPrice: total,
            paymentMethod: chosenPayment
        }).save();

        // Trừ tồn kho FoodCombo theo số lượng đặt
        if (comboDetails && typeof comboDetails === 'string') {
            for (const c of activeCombos) {
                const escapedName = c.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const m = comboDetails.match(new RegExp(`${escapedName}(?:\\s*\\([^)]*\\))?\\s*x(\\d+)`, 'i'));
                if (m && Number(m[1]) > 0) {
                    const qty = Number(m[1]);
                    await FoodCombo.updateOne({ _id: c._id, stock: { $gte: qty } }, { $inc: { stock: -qty } }).catch(() => {});
                }
            }
        }

        if (userId) {
            const earnedPoints = Math.floor(total / 1000);
            const userUpdate = {};
            if (validVoucherCode) userUpdate.$addToSet = { usedVouchers: validVoucherCode };
            if (earnedPoints > 0) userUpdate.$inc = { diemTichLuy: earnedPoints };
            const pushObj = {
                notifications: {
                    title: 'Đặt bắp nước thành công',
                    message: `Đơn ${comboDetails || 'Bắp nước F&B'} (${total.toLocaleString('vi-VN')}đ) đã sẵn sàng tại ${currentCinema}.`,
                    link: `/ve/${savedTicket._id}`
                }
            };
            if (earnedPoints > 0) {
                pushObj.pointHistory = {
                    type: 'earn',
                    points: earnedPoints,
                    description: 'Đặt bắp nước F&B'
                };
            }
            userUpdate.$push = pushObj;

            if (Object.keys(userUpdate).length > 0) {
                let updatedUser = await User.findByIdAndUpdate(userId, userUpdate, { new: true });
                if (updatedUser && earnedPoints > 0) {
                    const pts = updatedUser.diemTichLuy || 0;
                    const newTier = pts >= 1000 ? 'KimCuong' : (pts >= 600 ? 'Vang' : (pts >= 300 ? 'Bac' : 'Dong'));
                    if (updatedUser.hangHoiVien !== newTier) {
                        updatedUser = await User.findByIdAndUpdate(userId, { $set: { hangHoiVien: newTier } }, { new: true });
                    }
                }
                if (updatedUser) req.session.user = updatedUser;
            }
        }

        res.json({ 
            success: true, 
            ticketId: savedTicket._id, 
            message: 'Đơn bắp nước đã được xác nhận thành công! Vé nhận đồ ăn đã được tạo.' 
        });
    } catch (error) {
        console.error("Lỗi đặt bắp nước:", error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// [MỚI] API QUAN TÂM / LƯU PHIM SẮP CHIẾU
router.post('/api/quan-tam-phim/:id', async (req, res) => {
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).json({ success: false, requireLogin: true, error: 'Vui lòng đăng nhập để lưu phim yêu thích!' });
        }
        const movieId = req.params.id;
        if (!isValidObjectId(movieId)) {
            return res.status(400).json({ success: false, error: 'ID phim không hợp lệ' });
        }
        const userDoc = await User.findById(req.session.user._id);
        if (!userDoc) return res.status(404).json({ success: false });

        const list = Array.isArray(userDoc.watchlist) ? userDoc.watchlist.map(x => String(x)) : [];
        const exists = list.includes(String(movieId));
        const updated = await User.findByIdAndUpdate(
            userDoc._id,
            exists ? { $pull: { watchlist: movieId } } : { $addToSet: { watchlist: movieId } },
            { new: true }
        );
        req.session.user.watchlist = updated.watchlist;
        return res.json({ success: true, saved: !exists });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// [MỚI] API ĐÁNH DẤU ĐÃ ĐỌC THÔNG BÁO
router.post('/api/thong-bao/da-doc', async (req, res) => {
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.json({ success: false });
        }
        await User.updateOne(
            { _id: req.session.user._id },
            { $set: { 'notifications.$[].isRead': true } }
        );
        if (Array.isArray(req.session.user.notifications)) {
            req.session.user.notifications.forEach(n => { n.isRead = true; });
        }
        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false });
    }
});

router.get('/khuyen-mai', async (req, res) => {
    try { 
        res.render('trangkhuyenmai', { 
            vouchers: await Voucher.find({ isReward: { $ne: true } }).sort({ createdAt: -1 }) 
        }); 
    } catch (error) { 
        res.status(500).send("Lỗi tải trang"); 
    }
});
router.get('/uu-dai', (req, res) => res.redirect('/khuyen-mai'));

router.get('/tai-khoan', checkLogin, (req, res) => res.redirect('/tai-khoan/thong-tin'));
router.get('/tai-khoan/ve-cua-toi', checkLogin, async (req, res) => {
    try { 
        const [movieTickets, foodOrders] = await Promise.all([
            Ticket.find({ user: req.session.user._id }).populate('movie').sort({ _id: -1 }).lean(),
            FoodOrder.find({ user: req.session.user._id }).sort({ _id: -1 }).lean()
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
        res.render('lichsudatve', { 
            tickets,
            user: req.session.user || null
        }); 
    } catch (error) { 
        res.status(500).send("Lỗi tải lịch sử"); 
    }
});

// Helper kiểm tra và trao quà sinh nhật hàng năm tự động
async function checkAndAwardBirthdayGift(user) {
    if (!user || !user.ngaySinh) return false;
    try {
        const now = new Date();
        const currentYear = now.getFullYear();
        const birth = new Date(user.ngaySinh);
        
        // Kiểm tra đúng ngày và tháng sinh
        const isBirthdayToday = (now.getMonth() === birth.getMonth() && now.getDate() === birth.getDate());
        
        if (isBirthdayToday && user.lastBirthdayGiftYear !== currentYear) {
            const bdayCode = `BDAY${currentYear}-${user._id.toString().slice(-4).toUpperCase()}`;
            let bdayVoucher = await Voucher.findOne({ code: bdayCode });
            if (!bdayVoucher) {
                bdayVoucher = await new Voucher({
                    code: bdayCode,
                    title: `Ưu Đãi Mừng Sinh Nhật ${currentYear} (Giảm 100K)`,
                    discountType: 'fixed',
                    discountValue: 100000,
                    minOrderValue: 100000,
                    expiryDate: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
                    isReward: true,
                    rewardUser: user._id
                }).save();
            }
            
            if (!user.vouchers) user.vouchers = [];
            if (!user.vouchers.some(v => v.toString() === bdayVoucher._id.toString())) {
                user.vouchers.push(bdayVoucher._id);
            }
            
            // Tặng thêm 100 điểm thưởng mừng sinh nhật
            user.diemTichLuy = (user.diemTichLuy || 0) + 100;
            user.lastBirthdayGiftYear = currentYear;
            await user.save();
            return true;
        }
    } catch (err) {
        console.warn('Lỗi kiểm tra ưu đãi sinh nhật:', err);
    }
    return false;
}

router.get('/tai-khoan/thong-tin', checkLogin, async (req, res) => {
    try {
        const thongTinUser = await User.findById(req.session.user._id).populate('vouchers').populate('watchlist');
        if (!thongTinUser) return res.redirect('/dang-nhap');
        
        const birthdayAwarded = await checkAndAwardBirthdayGift(thongTinUser);
        if (birthdayAwarded) {
            await thongTinUser.populate('vouchers');
        }

        // Tự động kiểm tra và bù điểm cho mọi vé mà người dùng đã mua trong hệ thống (kể cả vé dùng voucher)
        const myTickets = await Ticket.find({ user: thongTinUser._id }).lean();
        if (myTickets.length > 0) {
            let totalOrderPoints = 0;
            myTickets.forEach(t => {
                let orderVal = 0;
                const orig = Number(t.originalPrice) || 0;
                const tot = Number(t.totalPrice) || 0;
                const disc = Number(t.discountAmount) || 0;
                if (orig > 0) orderVal = orig;
                else if (tot + disc > 0 && disc > 0) orderVal = tot + disc;
                else if (tot > 0) orderVal = tot;
                else {
                    let seatSum = 0;
                    if (Array.isArray(t.seats)) {
                        t.seats.forEach(s => {
                            const u = (s || '').toString().toUpperCase();
                            if (u.startsWith('F')) seatSum += 170000;
                            else if (u.startsWith('D') || u.startsWith('E')) seatSum += 95000;
                            else seatSum += 75000;
                        });
                    }
                    orderVal = seatSum + (Number(t.comboTotal) || 0);
                }
                totalOrderPoints += Math.floor(orderVal / 1000);
            });

            // Tính số điểm tích lũy sau khi trừ đi các điểm đã sử dụng để đổi voucher:
            const netExpectedPoints = Math.max(0, totalOrderPoints - (thongTinUser.diemDaDung || 0));
            // Nếu điểm tích lũy hiện tại thấp hơn số điểm xứng đáng từ lịch sử vé đã đặt:
            if ((thongTinUser.diemTichLuy || 0) < netExpectedPoints) {
                thongTinUser.diemTichLuy = netExpectedPoints;
                if (thongTinUser.diemTichLuy >= 1000) thongTinUser.hangHoiVien = 'KimCuong';
                else if (thongTinUser.diemTichLuy >= 600) thongTinUser.hangHoiVien = 'Vang';
                else if (thongTinUser.diemTichLuy >= 300) thongTinUser.hangHoiVien = 'Bac';
                else thongTinUser.hangHoiVien = 'Dong';
                await thongTinUser.save();
            }
        }
        req.session.user = thongTinUser;

        const allVouchers = await Voucher.find({ $or: [{ expiryDate: { $gte: new Date() } }, { expiryDate: null }] }).sort({ createdAt: -1 });
        const usedList = Array.isArray(thongTinUser.usedVouchers) ? thongTinUser.usedVouchers : [];
        const activeSavedVouchers = (Array.isArray(thongTinUser.vouchers) ? thongTinUser.vouchers : []).filter(v => v && v.code && !usedList.includes(v.code.toUpperCase()));
        const activeSystemVouchers = allVouchers.filter(v => v && v.code && !usedList.includes(v.code.toUpperCase()));

        res.render('thongtincanhan', { 
            user: thongTinUser, 
            vouchers: activeSystemVouchers || [], 
            savedVouchers: activeSavedVouchers || [],
            birthdayCelebration: birthdayAwarded,
            error: req.query.error || null, 
            success: req.query.success || (birthdayAwarded ? 'Chúc mừng sinh nhật! Bạn vừa nhận được Voucher Sinh Nhật 100K và +100 điểm thưởng!' : null)
        });
    } catch (error) { res.redirect('/dang-nhap'); }
});

// [ĐÃ SỬA] Cập nhật thông tin cá nhân và lưu thể loại phim yêu thích
router.post('/tai-khoan/cap-nhat', checkLogin, async (req, res) => {
    try {
        const { hoTen, sdt, ngaySinh, gender, favoriteGenres } = req.body;
        const genresList = favoriteGenres ? favoriteGenres.split(',').map(s => s.trim()).filter(Boolean) : [];
        const normalizedGender = (gender === 'Nu' || gender === 'Nữ') ? 'Nữ' : ((gender === 'Khac' || gender === 'Khác') ? 'Khác' : 'Nam');

        const updatedUser = await User.findByIdAndUpdate(
            req.session.user._id, 
            { 
                hoTen: hoTen ? hoTen.trim() : undefined, 
                soDienThoai: sdt ? sdt.trim() : undefined, 
                ngaySinh: ngaySinh ? new Date(ngaySinh) : null, 
                gioiTinh: normalizedGender,
                favoriteGenres: genresList
            }, 
            { new: true } 
        );
        if (!updatedUser) return res.redirect('/dang-nhap');
        
        const bdayAwarded = await checkAndAwardBirthdayGift(updatedUser);
        req.session.user = updatedUser; // Cập nhật lại session ngay lập tức
        
        let successMsg = 'Cập nhật hồ sơ thành công!';
        if (bdayAwarded) {
            successMsg = 'Chúc mừng sinh nhật! Bạn vừa nhận được Voucher Sinh Nhật 100K và +100 điểm thưởng!';
        }

        return new Promise((resolve, reject) => {
            req.session.save((err) => { if (err) return reject(err); resolve(); });
        }).then(() => res.redirect('/tai-khoan/thong-tin?success=' + encodeURIComponent(successMsg)));
    } catch (error) { res.status(500).send("Lỗi cập nhật: " + error.message); }
});

// [MỚI] API ĐỔI ĐIỂM THƯỞNG LẤY VOUCHER (50K, 100K) - KHẤU TRỪ ĐIỂM THỰC TẾ
router.post('/api/doi-diem-voucher', checkLogin, async (req, res) => {
    try {
        const { rewardType } = req.body;
        let cost = 500;
        let discountVal = 50000;
        let voucherTitle = 'Voucher 50.000đ Đổi Bằng Điểm Thưởng';
        let baseCode = 'CINEGO50K';

        if (rewardType === '100k') {
            cost = 1000;
            discountVal = 100000;
            voucherTitle = 'Voucher 100.000đ Đổi Bằng Điểm Thưởng';
            baseCode = 'CINEGO100K';
        }

        // Trừ điểm nguyên tử ở DB để chống bấm đúp đổi vượt số điểm hiện có
        const user = await User.findOneAndUpdate(
            { _id: req.session.user._id, diemTichLuy: { $gte: cost } },
            {
                $inc: { diemTichLuy: -cost, diemDaDung: cost },
                $push: {
                    pointHistory: {
                        type: 'redeem',
                        points: cost,
                        description: `Đổi ${voucherTitle}`
                    },
                    notifications: {
                        title: 'Đổi điểm thành công',
                        message: `Bạn vừa dùng ${cost} điểm để đổi ${voucherTitle}.`,
                        link: '/tai-khoan/thong-tin'
                    }
                }
            },
            { new: true }
        );
        if (!user) {
            const currentUser = await User.findById(req.session.user._id).lean();
            if (!currentUser) return res.status(404).json({ success: false, message: 'Không tìm thấy tài khoản!' });
            return res.status(400).json({ 
                success: false, 
                message: `Bạn không đủ điểm! Cần tối thiểu ${cost} điểm thưởng để đổi voucher này (Hiện có: ${currentUser.diemTichLuy || 0} điểm).` 
            });
        }

        // Cập nhật lại cấp bậc hội viên
        if (user.diemTichLuy >= 1000) user.hangHoiVien = 'KimCuong';
        else if (user.diemTichLuy >= 600) user.hangHoiVien = 'Vang';
        else if (user.diemTichLuy >= 300) user.hangHoiVien = 'Bac';
        else user.hangHoiVien = 'Dong';

        // Tạo mới voucher ưu đãi cho người dùng (đánh dấu isReward: true để không làm loạn danh sách voucher của Admin)
        const now = new Date();
        const code = `${baseCode}-${Date.now().toString(36).toUpperCase()}`;
        const newVoucher = await new Voucher({
            code: code,
            title: voucherTitle,
            discountType: 'fixed',
            discountValue: discountVal,
            minOrderValue: discountVal,
            expiryDate: new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000),
            isReward: true,
            rewardUser: user._id
        }).save();

        if (!user.vouchers) user.vouchers = [];
        user.vouchers.push(newVoucher._id);
        await user.save();
        req.session.user = user;

        res.json({
            success: true,
            message: `Đổi thành công Voucher ${discountVal.toLocaleString('vi-VN')}đ! Bạn đã trừ ${cost} điểm. Số điểm còn lại: ${user.diemTichLuy}`,
            remainingPoints: user.diemTichLuy,
            voucher: {
                _id: newVoucher._id,
                code: newVoucher.code,
                title: newVoucher.title,
                discountValue: newVoucher.discountValue
            }
        });
    } catch (err) {
        console.error('Lỗi đổi điểm voucher:', err);
        res.status(500).json({ success: false, message: 'Lỗi máy chủ khi đổi điểm: ' + err.message });
    }
});

// [ĐÃ SỬA] Route Đổi mật khẩu an toàn, dùng flash message thay cho script alert
router.post('/tai-khoan/doi-mat-khau', checkLogin, async (req, res, next) => {
    try {
        const { currentPassword, newPassword, confirmPassword } = req.body;
        const user = await User.findById(req.session.user._id).populate('vouchers');
        
        if (!user) return res.redirect('/dang-nhap');

        const renderError = async (errMsg) => {
            const vouchers = await Voucher.find({ $or: [{ expiryDate: { $gte: new Date() } }, { expiryDate: null }] }).sort({ createdAt: -1 });
            return res.render('thongtincanhan', { 
                user, 
                vouchers: vouchers || [], 
                savedVouchers: user.vouchers || [],
                error: errMsg, 
                success: null 
            });
        };

        const isMatch = await bcrypt.compare(currentPassword, user.matKhau);
        if (!isMatch) return renderError('Mật khẩu hiện tại không chính xác! Vui lòng thử lại.');

        if (newPassword !== confirmPassword) {
            return renderError('Mật khẩu mới và xác nhận không khớp!');
        }

        const pwCheck = validatePasswordStrength(newPassword);
        if (!pwCheck.valid) {
            return renderError(pwCheck.message);
        }

        const salt = await bcrypt.genSalt(10);
        user.matKhau = await bcrypt.hash(newPassword, salt);
        await user.save();
        
        req.session.destroy(); // Đổi mật khẩu xong bắt đăng nhập lại cho an toàn
        res.render('trangdangnhap', { 
            success: 'Đổi mật khẩu thành công! Vui lòng đăng nhập lại.', 
            error: null, 
            email: user.email 
        });
    } catch (err) {
        console.error(err);
        next(err);
    }
});

// [GIAI ĐOẠN 3] NÂNG CẤP XÁC THỰC, VALIDATION & FLASH MESSAGES
router.get('/dang-nhap', (req, res) => {
    const returnTo = req.query.returnTo || (req.session && req.session.returnTo) || '';
    if (req.session.user) {
        return res.redirect(returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/');
    }
    const warning = req.query.warning || null;
    res.render('trangdangnhap', { error: null, success: null, warning, email: '', returnTo });
});

router.get('/dang-ky', (req, res) => {
    const returnTo = req.query.returnTo || (req.session && req.session.returnTo) || '';
    if (req.session.user) {
        return res.redirect(returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/');
    }
    res.render('trangdangky', { error: null, success: null, formData: {}, returnTo });
});

router.get('/quen-mat-khau', (req, res) => {
    res.render('trangquenmkhau', { error: null, success: null, email: '' });
});

router.post('/dang-ky', async (req, res) => {
    try {
        const { hoTen, email, matKhau, soDienThoai, returnTo } = req.body;
        const formData = { hoTen, email, soDienThoai };
        const safeReturnTo = returnTo || req.query.returnTo || '';

        if (!hoTen || hoTen.trim().length < 2) {
            return res.render('trangdangky', { error: 'Họ và tên tối thiểu 2 ký tự.', formData, returnTo: safeReturnTo });
        }
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!email || !emailRegex.test(email.trim())) {
            return res.render('trangdangky', { error: 'Địa chỉ email không đúng định dạng.', formData, returnTo: safeReturnTo });
        }
        if (!soDienThoai || !/^[0-9]{10}$/.test(soDienThoai.trim())) {
            return res.render('trangdangky', { error: 'Số điện thoại phải gồm đúng 10 chữ số.', formData, returnTo: safeReturnTo });
        }
        const pwCheck = validatePasswordStrength(matKhau);
        if (!pwCheck.valid) {
            return res.render('trangdangky', { error: pwCheck.message, formData, returnTo: safeReturnTo });
        }

        const existing = await User.findOne({ email: email.toLowerCase().trim() });
        if (existing) {
            return res.render('trangdangky', { error: 'Địa chỉ email này đã được sử dụng. Vui lòng đăng nhập hoặc dùng email khác.', formData, returnTo: safeReturnTo });
        }

        const hashedPassword = await bcrypt.hash(matKhau, 10);
        await User.create({ 
            hoTen: hoTen.trim(), 
            email: email.toLowerCase().trim(), 
            matKhau: hashedPassword, 
            soDienThoai: soDienThoai.trim(), 
            vaiTro: 'user',
            diemTichLuy: 0,
            hangHoiVien: 'Dong',
            favoriteGenres: []
        });

        res.render('trangdangnhap', { 
            success: 'Đăng ký tài khoản thành công! Vui lòng đăng nhập để tiếp tục đặt vé.', 
            error: null, 
            warning: null,
            email: email.toLowerCase().trim(),
            returnTo: safeReturnTo
        });
    } catch (error) { 
        console.error("Lỗi đăng ký:", error);
        if (error && error.code === 11000) {
            return res.render('trangdangky', { error: 'Địa chỉ email này đã được sử dụng. Mỗi email chỉ đăng ký được 1 tài khoản!', formData: req.body, returnTo: req.body.returnTo || '' });
        }
        res.render('trangdangky', { error: 'Lỗi đăng ký: ' + error.message, formData: req.body, returnTo: req.body.returnTo || '' }); 
    }
});

router.post('/dang-nhap', async (req, res) => {
    try {
        const { email, matKhau, returnTo } = req.body;
        const safeReturnTo = returnTo || req.query.returnTo || (req.session && req.session.returnTo) || '';
        if (!email || !matKhau) {
            return res.render('trangdangnhap', { error: 'Vui lòng nhập đầy đủ email và mật khẩu.', success: null, warning: null, email: email || '', returnTo: safeReturnTo });
        }

        const user = await User.findOne({ email: email.toLowerCase().trim() });
        if (!user) {
            return res.render('trangdangnhap', { error: 'Email hoặc mật khẩu không chính xác. Vui lòng thử lại!', success: null, warning: null, email, returnTo: safeReturnTo });
        }

        const isMatch = await bcrypt.compare(matKhau, user.matKhau);
        if (!isMatch) { 
            return res.render('trangdangnhap', { error: 'Email hoặc mật khẩu không chính xác. Vui lòng thử lại!', success: null, warning: null, email, returnTo: safeReturnTo });
        }

        req.session.user = user;
        req.session.save((err) => {
            if (err) console.error("Session save error:", err);
            if (safeReturnTo && safeReturnTo.startsWith('/') && !safeReturnTo.startsWith('//')) {
                delete req.session.returnTo;
                return res.redirect(safeReturnTo);
            }
            res.redirect('/?success=' + encodeURIComponent('Đăng nhập thành công! Chào mừng ' + (user.hoTen || 'bạn') + ' trở lại CineGo.'));
        });
    } catch (error) { 
        console.error("Lỗi đăng nhập:", error);
        res.render('trangdangnhap', { error: 'Lỗi đăng nhập: ' + error.message, success: null, warning: null, email: req.body.email || '', returnTo: req.body.returnTo || '' }); 
    }
});

router.get('/dang-xuat', (req, res) => {
    req.session.destroy((err) => {
        if (err) console.error("Lỗi hủy session khi đăng xuất:", err);
        res.clearCookie('connect.sid');
        res.redirect('/?info=' + encodeURIComponent('Đã đăng xuất tài khoản an toàn.'));
    });
});

async function sendEmailHtml(toEmail, subject, html) {
    const webhookUrl = (process.env.GOOGLE_MAIL_WEBHOOK_URL || '').trim();
    if (webhookUrl) {
        const resp = await fetch(webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                to: toEmail,
                subject,
                html,
                name: 'Rạp phim CineGo',
                secret: process.env.GOOGLE_MAIL_SECRET || ''
            }),
            signal: AbortSignal.timeout(15000)
        });
        const text = await resp.text();
        let data = null;
        try { data = JSON.parse(text); } catch (_) {}
        if (!resp.ok || (data && data.ok === false)) {
            throw new Error((data && data.error) || `Apps Script HTTP ${resp.status}`);
        }
        return { sent: true };
    }

    const smtpUser = process.env.SMTP_USER;
    const smtpPass = process.env.SMTP_PASS;
    if (!smtpUser || !smtpPass) {
        return { sent: false, reason: 'missing_config' };
    }
    const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: smtpUser, pass: smtpPass },
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000
    });
    await transporter.sendMail({
        from: `"Rạp phim CineGo" <${smtpUser}>`,
        to: toEmail,
        subject,
        html
    });
    return { sent: true };
}

async function sendTicketConfirmationEmail(toEmail, bookerName, ticket, movieTitle) {
    const seatsText = Array.isArray(ticket.seats) && ticket.seats.length > 0 ? ticket.seats.join(', ') : 'Đặt bắp nước';
    const subject = `CineGo — Xác nhận vé xem phim: ${movieTitle}`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; border: 1px solid #E5E0D5; background: #FAF8F5;">
            <h2 style="color: #121316; margin-top: 0;">CINEGO — XÁC NHẬN ĐẶT VÉ THÀNH CÔNG</h2>
            <p style="color: #474A54; font-size: 14px;">Xin chào <strong>${bookerName}</strong>, đơn vé của bạn đã được thanh toán thành công.</p>
            <div style="background: #FFFFFF; border: 1px solid #E5E0D5; padding: 16px; margin: 16px 0; font-size: 13px; color: #121316; line-height: 1.7;">
                <div><strong>Mã vé:</strong> ${ticket._id}</div>
                <div><strong>Phim:</strong> ${movieTitle}</div>
                <div><strong>Rạp:</strong> ${ticket.cinema || 'CineGo'}</div>
                <div><strong>Suất chiếu:</strong> ${ticket.showTime || '--:--'} | ${ticket.showDate || '--'}</div>
                <div><strong>Ghế:</strong> ${seatsText}</div>
                ${ticket.comboDetails ? `<div><strong>Bắp nước:</strong> ${ticket.comboDetails}</div>` : ''}
                <div><strong>Tổng thanh toán:</strong> <span style="color: #BA2D27; font-weight: bold;">${(ticket.totalPrice || 0).toLocaleString('vi-VN')} đ</span></div>
            </div>
            <p style="color: #7A7E8B; font-size: 12px;">Vui lòng mở mục <strong>Vé của tôi</strong> trên CineGo để xem mã QR khi đến rạp.</p>
        </div>
    `;
    return sendEmailHtml(toEmail, subject, html);
}

async function sendResetOtpEmail(toEmail, otpCode) {
    const subject = 'Rạp phim CineGo — Mã xác nhận đặt lại mật khẩu của bạn';
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; border: 1px solid #E5E0D5; background: #FAF8F5;">
            <h2 style="color: #121316; margin-top: 0;">CINEGO — Khôi phục mật khẩu</h2>
            <p style="color: #474A54; font-size: 14px;">Bạn vừa yêu cầu đặt lại mật khẩu cho tài khoản <strong>${toEmail}</strong>.</p>
            <p style="color: #474A54; font-size: 14px;">Mã xác nhận 6 số của bạn (có hiệu lực trong <strong>15 phút</strong>):</p>
            <div style="font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #BA2D27; background: #FFFFFF; border: 2px solid #121316; padding: 14px; text-align: center; margin: 16px 0;">
                ${otpCode}
            </div>
            <p style="color: #7A7E8B; font-size: 12px;">Nếu bạn không thực hiện yêu cầu này, vui lòng bỏ qua email này.</p>
        </div>
    `;
    return sendEmailHtml(toEmail, subject, html);
}

router.post('/quen-mat-khau', async (req, res) => {
    try {
        const { email } = req.body;
        const normalizedEmail = (email || '').toLowerCase().trim();
        if (!normalizedEmail) {
            return res.render('trangquenmkhau', { error: 'Vui lòng nhập địa chỉ email!', success: null, email: '' });
        }

        const user = await User.findOne({ email: normalizedEmail });
        if (user) {
            const otp = String(crypto.randomInt(100000, 1000000));
            user.resetPasswordToken = crypto.createHash('sha256').update(otp).digest('hex');
            user.resetPasswordExpires = Date.now() + 15 * 60 * 1000; // 15 phút hiệu lực
            await user.save();

            const mailResult = await sendResetOtpEmail(user.email, otp);
            if (!mailResult.sent) {
                if (process.env.NODE_ENV !== 'production') {
                    console.info(`[DEV OTP] ${user.email}: ${otp}`);
                } else {
                    return res.render('trangquenmkhau', {
                        error: 'Hệ thống chưa cấu hình Gmail gửi mã (SMTP_USER / SMTP_PASS). Vui lòng liên hệ quản trị viên!',
                        success: null,
                        email: normalizedEmail
                    });
                }
            }
        }

        return res.redirect(`/dat-lai-mat-khau?email=${encodeURIComponent(normalizedEmail)}&success=${encodeURIComponent('Nếu email tồn tại trong hệ thống, mã xác nhận 6 số đã được gửi tới hộp thư của bạn (hiệu lực 15 phút).')}`);
    } catch (error) { 
        console.error("Lỗi quên mật khẩu:", error);
        res.render('trangquenmkhau', { error: 'Không thể gửi email xác nhận: ' + error.message, success: null, email: req.body.email || '' }); 
    }
});

router.get('/dat-lai-mat-khau', (req, res) => {
    const isPasswordStep = req.query.step === 'password';
    if (isPasswordStep) {
        if (!req.session.resetVerified) {
            return res.redirect(`/dat-lai-mat-khau?error=${encodeURIComponent('Vui lòng xác nhận mã OTP trước khi đặt mật khẩu mới.')}`);
        }
        return res.render('trangdatlaimk', {
            step: 'password',
            token: '',
            email: req.session.resetVerified.email || '',
            success: req.query.success || null,
            error: req.query.error || null,
            title: 'Thiết Lập Mật Khẩu Mới — CineGo'
        });
    }
    res.render('trangdatlaimk', {
        step: 'otp',
        token: '',
        email: req.query.email || '',
        success: req.query.success || null,
        error: req.query.error || null,
        title: 'Xác Nhận Mã OTP — CineGo'
    });
});

router.post('/xac-nhan-otp', async (req, res) => {
    try {
        const { email, otp } = req.body;
        const normalizedEmail = (email || '').toLowerCase().trim();
        const cleanOtp = (otp || '').trim();

        const renderOtpErr = (msg) => res.render('trangdatlaimk', {
            step: 'otp',
            token: '',
            email: normalizedEmail,
            success: null,
            error: msg,
            title: 'Xác Nhận Mã OTP — CineGo'
        });

        if (!normalizedEmail || !/^\d{6}$/.test(cleanOtp)) {
            return renderOtpErr('Vui lòng nhập đúng email và mã xác nhận gồm 6 chữ số.');
        }

        const otpHash = crypto.createHash('sha256').update(cleanOtp).digest('hex');
        const user = await User.findOne({
            email: normalizedEmail,
            resetPasswordToken: otpHash,
            resetPasswordExpires: { $gt: Date.now() }
        });

        if (!user) {
            return renderOtpErr('Mã xác nhận không đúng hoặc đã hết hạn (quá 15 phút).');
        }

        req.session.resetVerified = { email: user.email, tokenHash: otpHash };
        return res.redirect(`/dat-lai-mat-khau?step=password&success=${encodeURIComponent('Xác nhận mã OTP thành công! Vui lòng nhập mật khẩu mới.')}`);
    } catch (error) {
        console.error("Lỗi xác nhận OTP:", error);
        res.render('trangdatlaimk', {
            step: 'otp',
            token: '',
            email: req.body.email || '',
            success: null,
            error: 'Lỗi kiểm tra mã OTP: ' + error.message,
            title: 'Xác Nhận Mã OTP — CineGo'
        });
    }
});

router.post('/dat-lai-mat-khau', async (req, res) => {
    try {
        const verified = req.session.resetVerified;
        if (!verified || !verified.email || !verified.tokenHash) {
            return res.redirect(`/dat-lai-mat-khau?error=${encodeURIComponent('Phiên xác nhận OTP đã hết hạn. Vui lòng nhập lại mã OTP.')}`);
        }

        const { newPassword, confirmPassword } = req.body;
        const renderPwErr = (msg) => res.render('trangdatlaimk', {
            step: 'password',
            token: '',
            email: verified.email,
            success: null,
            error: msg,
            title: 'Thiết Lập Mật Khẩu Mới — CineGo'
        });

        const user = await User.findOne({
            email: verified.email,
            resetPasswordToken: verified.tokenHash,
            resetPasswordExpires: { $gt: Date.now() }
        });

        if (!user) {
            delete req.session.resetVerified;
            return res.redirect(`/dat-lai-mat-khau?error=${encodeURIComponent('Mã xác nhận đã hết hạn (quá 15 phút). Vui lòng gửi lại yêu cầu.')}`);
        }

        const pwCheck = validatePasswordStrength(newPassword);
        if (!pwCheck.valid) return renderPwErr(pwCheck.message);
        if (newPassword !== confirmPassword) return renderPwErr('Mật khẩu mới và xác nhận mật khẩu không khớp!');

        if (user.matKhau) {
            const isSame = await bcrypt.compare(newPassword, user.matKhau);
            if (isSame) {
                return renderPwErr('Mật khẩu mới không được trùng với mật khẩu trước đó. Vui lòng chọn mật khẩu khác!');
            }
        }

        user.matKhau = await bcrypt.hash(newPassword, 10);
        user.resetPasswordToken = undefined;
        user.resetPasswordExpires = undefined;
        await user.save();
        delete req.session.resetVerified;

        res.render('trangdangnhap', {
            success: 'Đặt lại mật khẩu thành công! Vui lòng đăng nhập với mật khẩu mới.',
            error: null,
            warning: null,
            email: user.email,
            returnTo: ''
        });
    } catch (error) {
        console.error("Lỗi đặt lại mật khẩu:", error);
        res.render('trangdatlaimk', {
            step: 'password',
            token: '',
            email: (req.session.resetVerified && req.session.resetVerified.email) || '',
            success: null,
            error: 'Lỗi cập nhật mật khẩu: ' + error.message,
            title: 'Thiết Lập Mật Khẩu Mới — CineGo'
        });
    }
});

// [MỚI] TRANG NHẬP MẬT KHẨU MỚI TỪ TOKEN BẢO MẬT
router.get('/dat-lai-mat-khau/:token', async (req, res) => {
    try {
        const user = await User.findOne({
            resetPasswordToken: req.params.token,
            resetPasswordExpires: { $gt: Date.now() }
        });
        if (!user) {
            return res.render('trangquenmkhau', {
                error: 'Liên kết đặt lại mật khẩu không hợp lệ hoặc đã hết hạn (quá 15 phút). Vui lòng gửi lại yêu cầu.',
                success: null,
                email: ''
            });
        }
        res.render('trangdatlaimk', { token: req.params.token, error: null, title: 'Thiết Lập Mật Khẩu Mới — CineGo' });
    } catch (error) {
        console.error("Lỗi liên kết đặt lại mật khẩu:", error);
        res.redirect('/quen-mat-khau');
    }
});

// [MỚI] XÁC NHẬN LƯU MẬT KHẨU MỚI
router.post('/dat-lai-mat-khau/:token', async (req, res) => {
    try {
        const { newPassword, confirmPassword } = req.body;
        const user = await User.findOne({
            resetPasswordToken: req.params.token,
            resetPasswordExpires: { $gt: Date.now() }
        });

        if (!user) {
            return res.render('trangquenmkhau', {
                error: 'Phiên đặt lại mật khẩu đã hết hạn. Vui lòng thực hiện lại yêu cầu.',
                success: null,
                email: ''
            });
        }

        const pwCheck = validatePasswordStrength(newPassword);
        if (!pwCheck.valid) {
            return res.render('trangdatlaimk', {
                token: req.params.token,
                error: pwCheck.message,
                title: 'Thiết Lập Mật Khẩu Mới — CineGo'
            });
        }

        if (newPassword !== confirmPassword) {
            return res.render('trangdatlaimk', {
                token: req.params.token,
                error: 'Mật khẩu mới và xác nhận mật khẩu không khớp!',
                title: 'Thiết Lập Mật Khẩu Mới — CineGo'
            });
        }

        if (user.matKhau) {
            const isSame = await bcrypt.compare(newPassword, user.matKhau);
            if (isSame) {
                return res.render('trangdatlaimk', {
                    token: req.params.token,
                    error: 'Mật khẩu mới không được trùng với mật khẩu trước đó. Vui lòng chọn mật khẩu khác!',
                    title: 'Thiết Lập Mật Khẩu Mới — CineGo'
                });
            }
        }

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        user.matKhau = hashedPassword;
        user.resetPasswordToken = undefined;
        user.resetPasswordExpires = undefined;
        await user.save();

        res.render('trangdangnhap', {
            success: 'Đặt lại mật khẩu thành công! Vui lòng đăng nhập với mật khẩu mới.',
            error: null,
            email: user.email
        });
    } catch (error) {
        console.error("Lỗi lưu mật khẩu mới:", error);
        res.render('trangdatlaimk', {
            token: req.params.token,
            error: 'Lỗi cập nhật mật khẩu: ' + error.message,
            title: 'Thiết Lập Mật Khẩu Mới — CineGo'
        });
    }
});

module.exports = router;