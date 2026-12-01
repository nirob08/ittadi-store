import mongoose from 'mongoose';

const ReviewSchema = new mongoose.Schema(
  {
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', required: true, index: true },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
    verifiedPurchase: { type: Boolean, default: false },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, required: true, trim: true, maxlength: 1000 },
    images: {
      type: [{ type: String, trim: true, maxlength: 2048 }],
      default: [],
      validate: { validator: (images) => images.length <= 3, message: 'A review can include up to 3 images.' },
    },
  },
  { timestamps: true },
);

ReviewSchema.index({ productId: 1, customerId: 1 }, { unique: true });

export default mongoose.models.Review || mongoose.model('Review', ReviewSchema);
