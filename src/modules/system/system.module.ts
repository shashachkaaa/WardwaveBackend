import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CqrsModule } from '@nestjs/cqrs';

import { AxiosModule } from '@common/axios';

import { SubscriptionResponseRulesModule } from '@modules/subscription-response-rules/subscription-response-rules.module';

import { TrafficController, TrafficStatusController } from '../traffic/traffic.controller';
import { TrafficService } from '../traffic/traffic.service';
import { UsersModule } from '../users/users.module';
import { RouteCounterInterceptor } from './interceptors/route-counter.interceptor';
import { RouteCounterService } from './route-counter.service';
import { SystemController } from './system.controller';
import { SystemService } from './system.service';

@Module({
    imports: [AxiosModule, UsersModule, CqrsModule, SubscriptionResponseRulesModule],
    controllers: [SystemController, TrafficController, TrafficStatusController],
    providers: [
        TrafficService,
        SystemService,
        RouteCounterService,
        {
            provide: APP_INTERCEPTOR,
            useClass: RouteCounterInterceptor,
        },
    ],
})
export class SystemModule {}
