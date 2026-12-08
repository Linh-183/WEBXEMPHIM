const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
    hoTen: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    matKhau: { type: String, required: true },
    soDienThoai: { type: String }, // Khớp với DB
    ngaySinh: { type: Date }, 
    gioiTinh: { type: String, enum: ['Nam', 'Nữ', 'Khác', 'Nu', 'Khac'] },
    vaiTro: { type: String, default: 'user' }, // 'user' hoặc 'admin'
    diemTichLuy: { type: Number, default: 0 },
    diemDaDung: { type: Number, default: 0 }, // Tổng điểm thưởng người dùng đã đổi lấy voucher
    hangHoiVien: { type: String, default: 'Dong', enum: ['Dong', 'Bac', 'Vang', 'KimCuong'] },
    favoriteGenres: [{ type: String }],
    lastBirthdayGiftYear: { type: Number }, // Năm gần nhất đã nhận quà sinh nhật
    vouchers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Voucher' }], // Danh sách voucher đã lưu vào ví
    usedVouchers: [{ type: String }], // Danh sách các mã voucher người dùng đã sử dụng (chống tái sử dụng voucher 1 lần)
    watchlist: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Movie' }], // Danh sách phim sắp chiếu đang quan tâm
    pointHistory: [{
        type: { type: String, enum: ['earn', 'redeem'], required: true },
        points: { type: Number, required: true },
        description: { type: String, default: '' },
        createdAt: { type: Date, default: Date.now }
    }],
    notifications: [{
        title: { type: String, required: true },
        message: { type: String, default: '' },
        link: { type: String, default: '' },
        isRead: { type: Boolean, default: false },
        createdAt: { type: Date, default: Date.now }
    }],
    resetPasswordToken: { type: String },
    resetPasswordExpires: { type: Date }
}, { timestamps: true });

module.exports = mongoose.model('User', userSchema);
