import mongoose from 'mongoose';
import { NextResponse } from 'next/server';
import { isAdminRequest } from '@/lib/admin-auth';
import dbConnect from '@/lib/mongodb';
import { productMediaBucket } from '@/lib/product-media';
import Review from '@/models/Review';

export async function DELETE(request, { params }) {
  if (!isAdminRequest(request)) {
    return NextResponse.json({ error: 'Admin login required.' }, { status: 401 });
  }

  const { id } = await params;
  if (!/^[a-f\d]{24}$/i.test(id)) {
    return NextResponse.json({ error: 'Review not found.' }, { status: 404 });
  }

  try {
    await dbConnect();
    const review = await Review.findById(id).select('images');
    if (!review) return NextResponse.json({ error: 'Review not found.' }, { status: 404 });

    const mediaIds = [...new Set((review.images || []).map((image) => {
      const match = typeof image === 'string' ? /^\/api\/media\/([a-f\d]{24})$/i.exec(image) : null;
      return match?.[1]?.toLowerCase() || '';
    }).filter(Boolean))];
    const deletion = await Review.deleteOne({ _id: review._id });
    if (deletion.deletedCount !== 1) {
      return NextResponse.json({ error: 'Review could not be deleted.' }, { status: 409 });
    }

    let warning = '';
    if (mediaIds.length) {
      const bucket = productMediaBucket();
      for (const mediaId of mediaIds) {
        try {
          const objectId = new mongoose.Types.ObjectId(mediaId);
          const file = await bucket.find({
            _id: objectId,
            'metadata.purpose': 'review-image',
          }).next();
          if (file) await bucket.delete(objectId);
        } catch (cleanupError) {
          console.error('Deleted review photo could not be removed:', cleanupError);
          warning = 'The review was deleted, but an attached photo could not be removed.';
        }
      }
    }

    return NextResponse.json({ success: true, warning });
  } catch (error) {
    console.error('Customer review could not be deleted:', error);
    return NextResponse.json({ error: 'Customer review could not be deleted.' }, { status: 500 });
  }
}
