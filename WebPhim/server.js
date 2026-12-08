// File: server.js
process.env.TZ = 'Asia/Ho_Chi_Minh'; // Cố định múi giờ Việt Nam (UTC+7) trên mọi nền tảng server/cloud
const express = require('express');
const mongoose = require('mongoose');
const path = require('path');
const session = require('express-session');
const cron = require('node-cron');
const http = require('http');
const { Server } = require('socket.io');

// Khai báo các Model cần thiết cho Cron Job
const Movie = require('./models/Movie');
const Voucher = require('./models/Voucher');
const FlashSale = require('./models/FlashSale');

const app = express();
const PORT = process.env.PORT || 3000;
app.set('trust proxy', 1);

if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
    console.warn('⚠️ WARNING: SESSION_SECRET is not set in production!');
}

// ==========================================
// 1. CẤU HÌNH GIAO DIỆN VÀ TÀI NGUYÊN TĨNH
// ==========================================
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// Cấp quyền truy cập công khai cho thư mục public (chứa CSS, JS, hình ảnh)
app.use(express.static(path.join(__dirname, 'public')));

// ==========================================
// 2. MIDDLEWARE XỬ LÝ DỮ LIỆU TỪ FORM (Rất quan trọng)
// ==========================================
// Đọc dữ liệu gửi lên từ thẻ <form> (ví dụ form cập nhật thông tin cá nhân)
app.use(express.urlencoded({ extended: true }));
// Đọc dữ liệu định dạng JSON (dùng khi fetch/axios API)
app.use(express.json());
// Hỗ trợ đọc dữ liệu text/plain và beacon payload khi người dùng thoát trang/đóng tab
app.use(express.text({ type: ['text/*', 'application/json'] }));

// ==========================================
// 3. CẤU HÌNH SESSION LƯU MONGODB ĐỂ QUẢN LÝ ĐĂNG NHẬP
// ==========================================
let isConnected = false;

const SessionModel = mongoose.model('Session', new mongoose.Schema({
    _id: String,
    expires: { type: Date, index: { expires: 0 } },
    session: mongoose.Schema.Types.Mixed
}));

class MongoSessionStore extends session.Store {
    get(sid, cb) {
        if (!isConnected) return cb(null, null);
        SessionModel.findOne({ _id: sid, expires: { $gt: new Date() } }).lean()
            .then(doc => cb(null, doc ? doc.session : null))
            .catch(err => cb(err));
    }
    set(sid, sess, cb) {
        if (!isConnected) return cb && cb(null);
        const maxAge = sess?.cookie?.maxAge || 1000 * 60 * 60 * 24;
        const expires = sess?.cookie?.expires ? new Date(sess.cookie.expires) : new Date(Date.now() + maxAge);
        SessionModel.findByIdAndUpdate(sid, { _id: sid, expires, session: sess }, { upsert: true })
            .then(() => cb && cb(null))
            .catch(err => cb && cb(err));
    }
    destroy(sid, cb) {
        if (!isConnected) return cb && cb(null);
        SessionModel.deleteOne({ _id: sid })
            .then(() => cb && cb(null))
            .catch(err => cb && cb(err));
    }
    touch(sid, sess, cb) {
        this.set(sid, sess, cb);
    }
}

app.use(session({
    secret: process.env.SESSION_SECRET || 'cinego_secret_key_sieu_bao_mat_2026',
    store: new MongoSessionStore(),
    resave: false,
    saveUninitialized: false,
    cookie: { 
        httpOnly: true, // Bảo vệ cookie phiên chống truy cập trộm bằng JavaScript XSS
        sameSite: 'lax', // Phòng chống tấn công CSRF
        secure: process.env.NODE_ENV === 'production',
        maxAge: 1000 * 60 * 60 * 24 // Giữ session trong 24 giờ
    }
}));

// Cache Flash Sale 30 giây để tránh truy vấn MongoDB 4 lần trên mỗi lượt tải trang
const flashSaleCache = { active: null, upcoming: null, expiresAt: 0 };
app.locals.clearFlashSaleCache = () => { flashSaleCache.expiresAt = 0; };

// Middleware chuyển dữ liệu người dùng và thông báo toàn cục sang biến cục bộ của Views
app.use(async (req, res, next) => {
    res.locals.user = req.session.user || null;
    res.locals.currentPath = req.path || '/';
    res.locals.flashError = req.query.error || null;
    res.locals.flashSuccess = req.query.success || null;
    res.locals.flashWarning = req.query.warning || null;
    res.locals.flashInfo = req.query.info || null;
    res.locals.activeFlashSale = null;
    res.locals.upcomingFlashSale = null;

    if (isConnected) {
        try {
            const now = new Date();
            if (Date.now() < flashSaleCache.expiresAt) {
                const cached = flashSaleCache.active;
                const cachedStillValid = !cached || (
                    (!cached.endTime || new Date(cached.endTime) >= now) &&
                    (!cached.totalQuantity || Number(cached.claimedQuantity || 0) < Number(cached.totalQuantity))
                );
                if (cachedStillValid) {
                    res.locals.activeFlashSale = cached;
                    res.locals.upcomingFlashSale = flashSaleCache.upcoming;
                    return next();
                }
                flashSaleCache.expiresAt = 0;
            }

            let active = await FlashSale.findOne({
                isActive: true,
                startTime: { $lte: now },
                endTime: { $gte: now },
                $expr: { $lt: [{ $ifNull: ['$claimedQuantity', 0] }, { $ifNull: ['$totalQuantity', 50] }] }
            }).sort({ startTime: -1 }).lean();

            if (!active) {
                const activeVoucher = await Voucher.findOne({
                    isActive: true,
                    isFlashSale: true,
                    flashStartTime: { $lte: now },
                    flashEndTime: { $gte: now }
                }).sort({ flashStartTime: -1 }).lean();

                if (activeVoucher) {
                    active = {
                        title: activeVoucher.title,
                        startTime: activeVoucher.flashStartTime,
                        endTime: activeVoucher.flashEndTime,
                        salePrice: (activeVoucher.discountType === 'fixed' ? activeVoucher.discountValue : 19000),
                        totalQuantity: activeVoucher.maxQuantity || 50,
                        claimedQuantity: activeVoucher.claimedQuantity || 0,
                        voucherCode: activeVoucher.code
                    };
                }
            }

            let upcoming = null;
            if (!active) {
                upcoming = await FlashSale.findOne({
                    isActive: true,
                    startTime: { $gt: now }
                }).sort({ startTime: 1 }).lean();

                if (!upcoming) {
                    const upVoucher = await Voucher.findOne({
                        isFlashSale: true,
                        flashStartTime: { $gt: now }
                    }).sort({ flashStartTime: 1 }).lean();

                    if (upVoucher) {
                        upcoming = {
                            title: upVoucher.title,
                            startTime: upVoucher.flashStartTime,
                            endTime: upVoucher.flashEndTime,
                            salePrice: (upVoucher.discountType === 'fixed' ? upVoucher.discountValue : 19000),
                            totalQuantity: upVoucher.maxQuantity || 50,
                            claimedQuantity: upVoucher.claimedQuantity || 0,
                            voucherCode: upVoucher.code
                        };
                    }
                }
            }

            flashSaleCache.active = active || null;
            flashSaleCache.upcoming = upcoming || null;
            flashSaleCache.expiresAt = Date.now() + 30000;
            res.locals.activeFlashSale = flashSaleCache.active;
            res.locals.upcomingFlashSale = flashSaleCache.upcoming;
        } catch (e) {
            // Không bao giờ để lỗi flash sale chặn luồng tải trang
        }
    }
    next();
});

// ==========================================
// 4. KẾT NỐI CƠ SỞ DỮ LIỆU MONGODB
// ==========================================
const dns = require('dns');
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/cinego_db';

if (MONGODB_URI.startsWith('mongodb+srv://')) {
    try {
        dns.setServers(['8.8.8.8', '8.8.4.4', '1.1.1.1']);
    } catch (dnsErr) {
        console.warn('DNS resolver set warning:', dnsErr.message);
    }
}

const connectDB = async () => {
    if (isConnected) return;
    try {
        await mongoose.connect(MONGODB_URI, { 
            serverSelectionTimeoutMS: 30000,
            connectTimeoutMS: 30000
        });
        isConnected = true;
        console.log('✅ KẾT NỐI MONGODB THÀNH CÔNG!');
        // Tự động phân loại toàn bộ voucher đổi bằng điểm thưởng cá nhân (không xuất hiện trên thanh toán chung)
        Voucher.updateMany({ code: { $regex: /^(CINEGO50K-|CINEGO100K-)/i } }, { $set: { isReward: true } }).catch(() => {});
        // Đồng bộ voucher Flash Sale: bỏ ràng buộc đơn tối thiểu để áp dụng được cho mọi vé phim 19k
        Voucher.updateMany({ $or: [{ code: 'FLASH19K' }, { code: /^FLASH/i }, { isFlashSale: true }] }, { $set: { minOrderValue: 0, isFlashSale: true, applicableTo: 'movie' } }).catch(() => {});
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        Movie.updateMany({ status: 'SapChieu', releaseDate: { $lte: today } }, { $set: { status: 'DangChieu' } }).catch(() => {});
    } catch (err) {
        console.error('❌ LỖI KẾT NỐI MONGODB! Đang tự động kết nối lại sau 5 giây...', err.message);
        setTimeout(connectDB, 5000);
    }
};
connectDB();

// ==========================================
// 5. ĐIỀU HƯỚNG ROUTER (ROUTING)
// ==========================================
const { checkAdmin } = require('./trung-gian/xac-thuc');
const duongDanQuanTri = require('./dieu-huong/quan-tri');
const duongDanKhachHang = require('./dieu-huong/khach-hang');

// Phân luồng: Mọi đường dẫn bắt đầu bằng /admin sẽ đi qua khâu kiểm tra xác thực
app.use('/admin', checkAdmin, duongDanQuanTri); 
// Phân luồng: Các đường dẫn dành cho khách (Trang chủ, đăng nhập, thông tin cá nhân...)
app.use('/', duongDanKhachHang);

// ==========================================
// 5.1. XỬ LÝ NGOẠI LỆ 404 & 500 CHUẨN CINEGO EDITORIAL
// ==========================================
// Bắt toàn bộ các đường dẫn không tồn tại (404 Not Found)
app.use((req, res, next) => {
    res.status(404).render('404', { title: '404 — Không Tìm Thấy Trang' });
});

// Bắt lỗi máy chủ nội bộ (500 Error Recovery Handler)
app.use((err, req, res, next) => {
    console.error('[SERVER ERROR]:', err);
    res.status(500).render('500', { title: '500 — Sự Cố Kỹ Thuật Máy Chủ', error: err });
});

// ==========================================
// 6. HỆ THỐNG TỰ ĐỘNG HÓA (CRON JOB)
// ==========================================
// Chạy tự động vào đúng 00:00 mỗi ngày để bảo trì dữ liệu
cron.schedule('0 0 * * *', async () => {
    try {
        // Cập nhật trạng thái phim từ "Sắp chiếu" sang "Đang chiếu" nếu đến ngày
        const today = new Date(); 
        today.setHours(0, 0, 0, 0);
        
        await Movie.updateMany(
            { status: 'SapChieu', releaseDate: { $lte: today } }, 
            { $set: { status: 'DangChieu' } }
        );

        // Dọn dẹp các voucher đã hết hạn quá 30 ngày để giảm tải database
        const thirtyDaysAgo = new Date(); 
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        
        await Voucher.deleteMany({ expiryDate: { $lt: thirtyDaysAgo } });
        
        console.log(`[CRON JOB] Hệ thống cập nhật trạng thái phim và dọn dẹp voucher thành công!`);
    } catch (error) { 
        console.error("[CRON JOB] Lỗi trong quá trình chạy tự động:", error); 
    }
});

// ==========================================
// 7. KHỞI CHẠY MÁY CHỦ & SOCKET.IO REAL-TIME
// ==========================================
const server = http.createServer(app);
const io = new Server(server);
app.set('io', io);

io.on('connection', (socket) => {
    socket.on('join-showtime', (roomKey) => {
        if (roomKey && typeof roomKey === 'string') {
            socket.join(roomKey);
        }
    });
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Server CineGo đang chạy tại http://0.0.0.0:${PORT}`);
}); 