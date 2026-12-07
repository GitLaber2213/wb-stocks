import { Test, TestingModule } from '@nestjs/testing';
import { StatusController } from './status.controller';
import { SyncService } from './sync.service';

describe('StatusController', () => {
  let controller: StatusController;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      controllers: [StatusController],
      providers: [{ provide: SyncService, useValue: { latest: () => null } }],
    }).compile();

    controller = app.get(StatusController);
  });

  it('returns an empty result before the first sync', async () => {
    await expect(controller.latest()).resolves.toEqual({ run: null });
  });
});
