export const nextOrderStatuses: Record<string, string[]> = {
  Placed: ['Confirmed', 'Delivered', 'Cancelled'],
  Confirmed: ['Processing', 'Delivered', 'Cancelled'],
  Processing: ['Shipped', 'Delivered', 'Cancelled'],
  Shipped: ['Out for delivery', 'Delivered'],
  'Out for delivery': ['Delivered'],
  Delivered: [],
  Cancelled: [],
};
