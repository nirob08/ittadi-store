import mongoose from 'mongoose';
import { randomBytes } from 'node:crypto';
import { NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { customerFromRequest } from '@/lib/customer-auth';
import Order, { PAYMENT_METHODS } from '@/models/Order';
import Product from '@/models/Product';
import Review from '@/models/Review';
import { getDeliveryFee, normalizeLegacyOrderBilling } from '@/lib/delivery';
import { createSslCommerzSession, getSslCommerzConfig } from '@/lib/sslcommerz';

async function cancelFailedGatewayOrder(orderId) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const order = await Order.findById(orderId).session(session);
      if (!order || order.paymentMethod !== 'SSLCOMMERZ' || order.paymentStatus !== 'pending') return;
      for (const item of order.items) {
        await Product.updateOne({ _id: item.productId }, { $inc: { stock: item.quantity } }, { session });
      }
      order.status = 'Cancelled';
      order.paymentStatus = 'failed';
      order.statusHistory.push({ status: 'Cancelled', note: 'Payment session could not be started' });
      await order.save({ session });
    });
  } finally {
    await session.endSession();
  }
}

export async function GET(request) {
  try {
    const customer = await customerFromRequest(request);
    if (!customer) return NextResponse.json({ error: 'Please sign in first.' }, { status: 401 });
    const [orders, reviews] = await Promise.all([
      Order.find({ customerId: customer._id })
        .select('-paymentValidationId')
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
      Review.find({ customerId: customer._id }).select('productId').lean(),
    ]);
    const reviewedProducts = new Set(reviews.map((review) => String(review.productId)));
    return NextResponse.json({
      orders: orders.map((order) => {
        const normalizedOrder = normalizeLegacyOrderBilling(order);
        return {
          ...normalizedOrder,
          items: normalizedOrder.items.map((item) => ({
            ...item,
            reviewed: reviewedProducts.has(String(item.productId)),
          })),
        };
      }),
    }, { headers: { 'Cache-Control': 'no-store, max-age=0, must-revalidate' } });
  } catch (error) {
    console.error('Customer orders could not be loaded:', error);
    return NextResponse.json({ error: 'Orders could not be loaded.' }, { status: 500 });
  }
}

export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }

  const requestedItems = body?.items;
  const deliveryAddress = body?.deliveryAddress;
  const paymentMethod = typeof body?.paymentMethod === 'string' ? body.paymentMethod : 'Cash on delivery';
  const paymentReference = typeof body?.paymentReference === 'string' ? body.paymentReference.trim() : '';
  if (!PAYMENT_METHODS.includes(paymentMethod)) {
    return NextResponse.json({ error: 'Choose a supported payment method.' }, { status: 400 });
  }
  if (paymentMethod.startsWith('Manual ') && !/^[a-zA-Z0-9-]{4,100}$/.test(paymentReference)) {
    return NextResponse.json({ error: 'Enter the bKash or Nagad transaction ID.' }, { status: 400 });
  }
  if (!Array.isArray(requestedItems) || requestedItems.length < 1 || requestedItems.length > 20) {
    return NextResponse.json({ error: 'An order must contain between 1 and 20 products.' }, { status: 400 });
  }
  const quantityById = new Map();
  for (const item of requestedItems) {
    if (typeof item?.productId !== 'string' || !/^[a-f\d]{24}$/i.test(item.productId)) {
      return NextResponse.json({ error: 'One of the selected products is invalid.' }, { status: 400 });
    }
    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      return NextResponse.json({ error: 'Product quantities must be whole numbers from 1 to 20.' }, { status: 400 });
    }
    const id = item.productId.toLowerCase();
    quantityById.set(id, (quantityById.get(id) || 0) + quantity);
    if (quantityById.get(id) > 20) {
      return NextResponse.json({ error: 'Product quantity cannot exceed 20.' }, { status: 400 });
    }
  }

  const address = {
    name: typeof deliveryAddress?.name === 'string' ? deliveryAddress.name.trim() : '',
    phone: typeof deliveryAddress?.phone === 'string' ? deliveryAddress.phone.trim() : '',
    street: typeof deliveryAddress?.street === 'string' ? deliveryAddress.street.trim() : '',
    area: typeof deliveryAddress?.area === 'string' ? deliveryAddress.area.trim() : '',
    district: typeof deliveryAddress?.district === 'string' ? deliveryAddress.district.trim() : '',
    postalCode: typeof deliveryAddress?.postalCode === 'string' ? deliveryAddress.postalCode.trim() : '',
  };
  if (
    address.name.length < 2 ||
    address.name.length > 120 ||
    !/^[+0-9][0-9 ()-]{6,22}$/.test(address.phone) ||
    !address.street ||
    address.street.length > 240 ||
    !address.area ||
    address.area.length > 100 ||
    !address.district ||
    address.district.length > 100 ||
    address.postalCode.length > 16
  ) {
    return NextResponse.json({ error: 'Enter a valid delivery name, phone and complete address.' }, { status: 400 });
  }

  if (deliveryAddress.location != null) {
    const latitude = Number(deliveryAddress.location.latitude);
    const longitude = Number(deliveryAddress.location.longitude);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return NextResponse.json({ error: 'The delivery location coordinates are invalid.' }, { status: 400 });
    }
    address.location = { latitude, longitude };
  }

  try {
    const customer = await customerFromRequest(request);
    if (!customer) return NextResponse.json({ error: 'Please sign in first.' }, { status: 401 });
    const appOrigin = new URL(request.url).origin;
    if (paymentMethod === 'SSLCOMMERZ' && !getSslCommerzConfig(appOrigin)) {
      return NextResponse.json(
        { error: 'Online payment is not configured yet. Choose COD or manual bKash/Nagad.' },
        { status: 503 },
      );
    }
    await dbConnect();
    const productIds = [...quantityById.keys()];
    const products = await Product.find({ _id: { $in: productIds } }).lean();
    if (products.length !== productIds.length) {
      return NextResponse.json({ error: 'One or more products are no longer available.' }, { status: 409 });
    }
    const items = products.map((product) => ({
      productId: product._id,
      name: product.name,
      image: product.image,
      quantity: quantityById.get(String(product._id).toLowerCase()),
      unitPrice: product.price,
    }));
    const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
    const deliveryFee = getDeliveryFee(address.district);
    const total = subtotal + deliveryFee;
    if (paymentMethod === 'SSLCOMMERZ' && (total < 10 || total > 500000)) {
      return NextResponse.json({ error: 'SSLCOMMERZ orders must total between ৳10 and ৳500,000.' }, { status: 400 });
    }
    const session = await mongoose.startSession();
    let order;
    try {
      await session.withTransaction(async () => {
        await Product.updateMany({ stock: { $exists: false } }, { $set: { stock: 10 } }, { session });
        for (const item of items) {
          const reservation = await Product.updateOne(
            { _id: item.productId, stock: { $gte: item.quantity } },
            { $inc: { stock: -item.quantity } },
            { session },
          );
          if (reservation.modifiedCount !== 1) {
            const unavailable = new Error(`Not enough stock for ${item.name}.`);
            unavailable.status = 409;
            throw unavailable;
          }
        }
        const [createdOrder] = await Order.create(
          [{
            orderNumber: `IT-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`,
            customerId: customer._id,
            items,
            subtotal,
            deliveryFee,
            total,
            deliveryAddress: address,
            paymentMethod,
            paymentStatus: paymentMethod === 'Cash on delivery' ? 'unpaid' : 'pending',
            paymentReference: paymentMethod.startsWith('Manual ') ? paymentReference : '',
            status: 'Placed',
            statusHistory: [{
              status: 'Placed',
              note: paymentMethod === 'Cash on delivery' ? 'Cash on delivery order received' : 'Order received, awaiting payment confirmation',
            }],
          }],
          { session },
        );
        order = createdOrder.toObject();
      });
    } finally {
      await session.endSession();
    }
    if (paymentMethod === 'SSLCOMMERZ') {
      try {
        const paymentUrl = await createSslCommerzSession(order, appOrigin, customer.email);
        return NextResponse.json({ success: true, order, paymentUrl }, { status: 201 });
      } catch (paymentError) {
        console.error('SSLCOMMERZ payment session could not be started:', paymentError);
        await cancelFailedGatewayOrder(order._id);
        return NextResponse.json(
          { error: 'The online payment session could not be started. No payment was taken; please try COD or contact support.' },
          { status: 502 },
        );
      }
    }
    return NextResponse.json({ success: true, order }, { status: 201 });
  } catch (error) {
    if (error?.status === 409) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    console.error('Order could not be placed:', error);
    return NextResponse.json({ error: 'Your order could not be placed. Please check the database connection and try again.' }, { status: 500 });
  }
}
