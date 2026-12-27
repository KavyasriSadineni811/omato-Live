export const OPENAPI_SPEC = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Live Dispatch & Tracking API',
    version: '1.0.0',
    description:
      'Production-ready real-time food order dispatch, rider location ingestion, live SSE/WebSocket tracking, HMAC-verified payment webhooks, and tool-grounded AI support backend.'
  },
  servers: [{ url: '/', description: 'Current host' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT'
      }
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message', 'request_id'],
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: {},
              request_id: { type: 'string' }
            }
          }
        }
      },
      LatLng: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90 },
          lng: { type: 'number', minimum: -180, maximum: 180 }
        }
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', example: 'ord_a1b2c3d4e5f6' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
          },
          total: { type: 'number', example: 349.5 },
          currency: { type: 'string', example: 'INR' },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED'] },
          dispatch_status: {
            type: 'string',
            enum: ['IDLE', 'QUEUED', 'OFFERED', 'ASSIGNED', 'NO_RIDER_AVAILABLE']
          },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          rider_id: { type: ['string', 'null'] },
          pickup: { $ref: '#/components/schemas/LatLng' },
          dropoff: { $ref: '#/components/schemas/LatLng' },
          surge_multiplier: { type: 'number', example: 1.0 },
          eta_seconds: { type: ['integer', 'null'], example: 780 },
          rider_location: {
            type: ['object', 'null'],
            properties: {
              lat: { type: 'number' },
              lng: { type: 'number' },
              heading: { type: ['number', 'null'] },
              speed_mps: { type: ['number', 'null'] },
              last_seen_at: { type: 'string', format: 'date-time' }
            }
          }
        }
      }
    }
  },
  paths: {
    '/health': {
      get: {
        tags: ['Ops'],
        summary: 'Health check and active infrastructure drivers',
        responses: { '200': { description: 'Service is healthy' } }
      }
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, rider, or admin user',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer', minimum: 1, maximum: 10 }
                }
              }
            }
          }
        },
        responses: { '201': { description: 'Account created with JWT token' } }
      }
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' }
                }
              }
            }
          }
        },
        responses: { '200': { description: 'Authenticated' } }
      }
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval Hooks'],
        summary: 'Create riders, restaurants, and customers near a coordinate (ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', example: 3 },
                  restaurants: { type: 'integer', example: 1 },
                  customers: { type: 'integer', example: 1 },
                  near: { $ref: '#/components/schemas/LatLng' },
                  rider_capacity: { type: 'integer', example: 2 }
                }
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Created actors with signed JWT tokens',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    riders: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string' },
                          token: { type: 'string' },
                          capacity: { type: 'integer' }
                        }
                      }
                    },
                    restaurants: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: { id: { type: 'string' }, token: { type: 'string' } }
                      }
                    },
                    customers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: { id: { type: 'string' }, token: { type: 'string' } }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order idempotently (requires Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            required: true,
            schema: { type: 'string' }
          }
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer' },
                        price: { type: 'number' }
                      }
                    }
                  },
                  total: { type: 'number' },
                  pickup: { $ref: '#/components/schemas/LatLng' },
                  dropoff: { $ref: '#/components/schemas/LatLng' },
                  notes: { type: 'string' }
                }
              }
            }
          }
        },
        responses: {
          '201': {
            description: 'Order created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } }
          },
          '200': {
            description: 'Idempotent replay',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } }
          },
          '409': { description: 'Idempotency key reused with different payload' }
        }
      }
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details including live rider location and ETA',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Order details',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } }
          },
          '404': { description: 'Order not found' }
        }
      }
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status via strict state machine (enqueues async dispatch on READY)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
                  },
                  reason: { type: 'string' }
                }
              }
            }
          }
        },
        responses: {
          '200': {
            description: 'Updated order',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } }
          },
          '409': { description: 'Illegal transition, payment required, or cancellation blocked' }
        }
      }
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Subscribe to live order tracking via Server-Sent Events (SSE)',
        description:
          'Authenticate via Authorization: Bearer <token> header or ?token=<token> query parameter. Emits snapshot, status_changed, rider_assigned, rider_location, eta_updated events. Also available over WebSocket at ws://<host>/ws/orders/{id}/track?token=<jwt>.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'query', name: 'token', required: false, schema: { type: 'string' } }
        ],
        responses: {
          '200': { description: 'text/event-stream tracking feed' }
        }
      }
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (every 5s; silent >60s marks rider OFFLINE)',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  heading: { type: 'number' },
                  speed_mps: { type: 'number' }
                }
              }
            }
          }
        },
        responses: { '200': { description: 'Location ingested and live ETA updated' } }
      }
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'List active pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Active offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['offer_id', 'order_id'],
                        properties: {
                          offer_id: { type: 'string' },
                          order_id: { type: 'string' },
                          distance_m: { type: 'integer' },
                          surge_multiplier: { type: 'number' },
                          batched_with_order_id: { type: ['string', 'null'] },
                          expires_at: { type: 'string', format: 'date-time' }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Atomically accept a dispatch offer (race-safe, enforces order exclusivity & rider capacity)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } }
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '409': { description: 'Expired, already assigned, or rider at capacity' }
        }
      }
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        tags: ['Riders'],
        summary: 'Decline a dispatch offer and trigger immediate re-dispatch',
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } }
        ],
        responses: { '200': { description: 'Offer rejected and order re-queued' } }
      }
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed HMAC-SHA256 payment provider webhook (idempotent)',
        parameters: [
          {
            in: 'header',
            name: 'X-Signature',
            required: true,
            schema: { type: 'string' },
            description: 'Format: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>'
          }
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' }
                    }
                  }
                }
              }
            }
          }
        },
        responses: {
          '200': { description: 'Webhook accepted (or duplicate skipped idempotently)' },
          '401': { description: 'Invalid HMAC signature' }
        }
      }
    },
    '/api/support/ask': {
      post: {
        tags: ['AI Support'],
        summary: 'Grounded AI support assistant backed by real order tool calls + delay classification',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' }
                }
              }
            }
          }
        },
        responses: { '200': { description: 'Grounded answer with tool_calls trace and delay_classification' } }
      }
    },
    '/api/ops/metrics': {
      get: {
        tags: ['Ops'],
        summary: 'Live operational metrics, queue depth, and surge zones (admin only)',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Metrics snapshot' } }
      }
    },
    '/api/ops/delays': {
      get: {
        tags: ['Ops'],
        summary: 'Active orders classified by delay reason for ops teams (admin only)',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Delay classifications' } }
      }
    }
  }
} as const;
