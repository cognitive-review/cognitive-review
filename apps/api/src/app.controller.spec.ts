import { Test, type TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DatabaseService } from './database/database.service';

describe('AppController', () => {
  let controller: AppController;
  const ping = jest.fn<Promise<void>, []>();

  beforeEach(async () => {
    ping.mockReset();
    ping.mockResolvedValue();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        AppService,
        {
          provide: DatabaseService,
          useValue: { ping },
        },
      ],
    }).compile();

    controller = module.get<AppController>(AppController);
  });

  it('reports a healthy service', () => {
    expect(controller.getHealth()).toEqual({
      service: 'cognitive-review-api',
      status: 'ok',
    });
  });

  it('reports readiness after PostgreSQL responds', async () => {
    await expect(controller.getReadiness()).resolves.toEqual({
      service: 'cognitive-review-api',
      status: 'ok',
      database: 'ok',
    });
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it('does not expose database errors through readiness', async () => {
    ping.mockRejectedValueOnce(
      new Error('postgresql://user:secret@localhost/cognitive_review'),
    );

    await expect(controller.getReadiness()).rejects.toMatchObject({
      response: {
        service: 'cognitive-review-api',
        status: 'unavailable',
        database: 'unavailable',
      },
      status: 503,
    });
  });
});
