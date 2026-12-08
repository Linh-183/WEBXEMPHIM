// File: models/Ticket.js
const mongoose = require('mongoose');

const ticketSchema = new mongoose.Schema({
    orderType: { type: String, enum: ['movie', 'concession'], default: 'movie' },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    movie: { type: mongoose.Schema.Types.ObjectId, ref: 'Movie', required: false },
    movieTitle: { type: String, default: '' },
    cinema: { type: String, required: true },
    room: { type: String, default: '' },
    showDate: { type: String, required: true }, 
    showTime: { type: String, required: true }, 
    seats: [String],
    hasCombo: { type: Boolean, default: false },
    bookerName: { type: String, default: '' },
    bookerPhone: { type: String, default: '' },
    bookerEmail: { type: String, default: '' },
    // [SỬA #4] Thêm 2 trường này — trước đây bị thiếu khiến dữ liệu combo bị mất khi lưu
    comboDetails: { type: String, default: '' },
    comboTotal: { type: Number, default: 0 },
    originalPrice: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    voucherCode: { type: String, default: '' },
    totalPrice: { type: Number, required: true },
    paymentMethod: { type: String }
}, { timestamps: true });

ticketSchema.index({ user: 1 });
ticketSchema.index({ movie: 1, cinema: 1, showDate: 1, showTime: 1 });
ticketSchema.index(
    { movie: 1, cinema: 1, showDate: 1, showTime: 1, seats: 1 },
    { unique: true, partialFilterExpression: { movie: { $type: 'objectId' } } }
);
ticketSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Ticket', ticketSchema);