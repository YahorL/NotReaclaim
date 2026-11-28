import type { FastifyInstance } from 'fastify';
import type { AppDeps, AfterMutation } from '../app.js';

/**
 * What a service needs: the app (its logger, for the running-pieces write), the deps, and the
 * replan trigger. Routes and MCP tools both call the services, so they share one code path.
 */
export interface ServiceContext {
  app: FastifyInstance;
  deps: AppDeps;
  afterMutation: AfterMutation;
}
