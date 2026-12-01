import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { customerFromRequest } from '@/lib/customer-auth';
import Order from '@/models/Order';
import Product from '@/models/Product';
import Review from '@/models/Review';
import { detectProductImageType, productImageExtension, productMediaBucket } from '@/lib/product-media';

const MAX_IMAGE_SIZE = 4 * 1024 * 1024;

export async function POST(request, { params }) {
  const { id } = await params;
  if (!/^[a-f\d]{24}$/i.test(id)) {
    return NextResponse.json({ error: 'Product not found.' }, { status: 404 });
  }

  try {
    const customer = await customerFromRequest(request);
    if (!customer) {
      return NextResponse.json({ error: 'Sign in with the account that placed the delivered order to upload review photos.' }, { status: 401 });
    }

    await dbConnect();
    const [product, deliveredOrder] = await Promise.all([
      Product.exists({ _id: id }),
      Order.exists({
        customerId: customer._id,
        status: 'Delivered',
        items: { $elemMatch: { productId: id } },
      }),
    ]);
    if (!product) return NextResponse.json({ error: 'Product not found.' }, { status: 404 });
    if (!deliveredOrder) {
      return NextResponse.json({ error: 'Review photos are available after this product is delivered to you.' }, { status: 403 });
    }
    if (await Review.exists({ customerId: customer._id, productId: id })) {
      return NextResponse.json({ error: 'You have already reviewed this product.' }, { status: 409 });
    }

    let formData;
    try {
      formData = await request.formData();
    } catch {
      return NextResponse.json({ error: 'Choose a JPEG, PNG or WebP review photo.' }, { status: 400 });
    }
    const file = formData.get('image');
    if (!file || typeof file.arrayBuffer !== 'function') {
      return NextResponse.json({ error: 'Choose a JPEG, PNG or WebP review photo.' }, { status: 400 });
    }
    if (file.size < 1 || file.size > MAX_IMAGE_SIZE) {
      return NextResponse.json({ error: 'Review photos must be smaller than 4 MB.' }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const contentType = detectProductImageType(buffer);
    if (!contentType || contentType !== file.type || !productImageExtension(contentType)) {
      return NextResponse.json({ error: 'The photo content must match a JPEG, PNG or WebP file.' }, { status: 400 });
    }

    const bucket = productMediaBucket();
    const existingPhotos = await bucket.find({
      'metadata.purpose': 'review-image',
      'metadata.customerId': String(customer._id),
      'metadata.productId': String(product._id),
    }).toArray();
    if (existingPhotos.length >= 3) {
      return NextResponse.json({ error: 'Remove a photo before uploading another. Reviews can include up to 3 photos.' }, { status: 409 });
    }
    const upload = bucket.openUploadStream(`review-${randomUUID()}.${productImageExtension(contentType)}`, {
      contentType,
      metadata: {
        purpose: 'review-image',
        customerId: String(customer._id),
        productId: String(product._id),
      },
    });
    await new Promise((resolve, reject) => {
      upload.once('error', reject);
      upload.once('finish', resolve);
      upload.end(buffer);
    });
    return NextResponse.json({ success: true, image: `/api/media/${upload.id}` }, { status: 201 });
  } catch (error) {
    console.error('Review photo could not be uploaded:', error);
    return NextResponse.json({ error: 'Review photo could not be uploaded.' }, { status: 500 });
  }
}

export async function DELETE(request, { params }) {
  const { id } = await params;
  if (!/^[a-f\d]{24}$/i.test(id)) {
    return NextResponse.json({ error: 'Product not found.' }, { status: 404 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Choose a review photo to remove.' }, { status: 400 });
  }
  const match = typeof body?.image === 'string'
    ? /^\/api\/media\/([a-f\d]{24})$/i.exec(body.image)
    : null;
  if (!match) return NextResponse.json({ error: 'Choose a valid review photo to remove.' }, { status: 400 });

  try {
    const customer = await customerFromRequest(request);
    if (!customer) {
      return NextResponse.json({ error: 'Sign in with the account that placed the delivered order to manage review photos.' }, { status: 401 });
    }

    await dbConnect();
    const imageId = new mongoose.Types.ObjectId(match[1]);
    const bucket = productMediaBucket();
    const file = await bucket.find({ _id: imageId }).next();
    if (
      !file ||
      file.metadata?.purpose !== 'review-image' ||
      file.metadata.customerId !== String(customer._id) ||
      String(file.metadata.productId).toLowerCase() !== id.toLowerCase()
    ) {
      return NextResponse.json({ error: 'Review photo not found.' }, { status: 404 });
    }
    if (await Review.exists({
      customerId: customer._id,
      productId: id,
      images: `/api/media/${file._id}`,
    })) {
      return NextResponse.json({ error: 'A photo cannot be removed after its review has been submitted.' }, { status: 409 });
    }

    await bucket.delete(imageId);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Review photo could not be removed:', error);
    return NextResponse.json({ error: 'Review photo could not be removed.' }, { status: 500 });
  }
}
