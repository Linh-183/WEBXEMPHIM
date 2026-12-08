// File: models/FoodOrder.js
const mongoose = require('mongoose');

const foodOrderSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    bookerName: { type: String, default: '' },
    bookerPhone: { type: String, default: '' },
    bookerEmail: { type: String, default: '' },
    cinema: { type: String, required: true },
    pickupDate: { type: String, required: true },
    comboDetails: { type: String, required: true },
    originalPrice: { type: Number, default: 0 },
    discountAmount: { type: Number, default: 0 },
    voucherCode: { type: String, default: '' },
    totalPrice: { type: Number, required: true },
    paymentMethod: { type: String, default: 'vietqr' },
    status: { type: String, enum: ['paid', 'picked_up'], default: 'paid' }
}, { timestamps: true });

foodOrderSchema.index({ user: 1 });
foodOrderSchema.index({ createdAt: -1 });

module.exports = mongoose.model('FoodOrder', foodOrderSchema);
