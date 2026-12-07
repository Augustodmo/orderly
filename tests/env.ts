/** Where the integration tests find PostgreSQL and RabbitMQ. CI sets these; the defaults match docker compose. */
export const POSTGRES_URL = process.env.TEST_POSTGRES_URL ?? 'postgres://orderly:orderly@localhost:5432';
export const RABBITMQ_URL = process.env.TEST_RABBITMQ_URL ?? 'amqp://guest:guest@localhost:5672';
export const RABBITMQ_API = process.env.TEST_RABBITMQ_API ?? 'http://guest:guest@localhost:15672';

/** Tests run in their own vhost and databases, so they never touch development data. */
export const VHOST = 'orderly_test';
export const SERVICES = ['orders', 'inventory', 'payments'] as const;
export type Service = (typeof SERVICES)[number];

export const databaseUrl = (service: Service) => `${POSTGRES_URL}/orderly_test_${service}`;
export const vhostUrl = `${RABBITMQ_URL}/${VHOST}`;
