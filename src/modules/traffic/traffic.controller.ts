import { Response } from 'express';

import {
    Body,
    Controller,
    Get,
    Param,
    ParseIntPipe,
    Post,
    Put,
    UseGuards,
    Res,
} from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';
import { Roles } from '@common/decorators/roles/roles';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import { active, schema } from './policy';
import { TrafficService } from './traffic.service';

@Controller('traffic')
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
export class TrafficController {
    constructor(private service: TrafficService) {}
    @Get() async list() {
        return { response: await this.service.list() };
    }
    @Post() async create(@Body() body: unknown) {
        return { response: await this.service.save(body) };
    }
    @Put(':id') async update(@Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
        return { response: await this.service.save(body, id) };
    }
    @Post('sync') async sync() {
        return { response: await this.service.sync() };
    }
    @Post(':id/:action') async action(
        @Param('id', ParseIntPipe) id: number,
        @Param('action') action: string,
    ) {
        return { response: await this.service.action(id, action) };
    }
}

@Controller('traffic-status')
export class TrafficStatusController {
    constructor(private db: PrismaService) {}
    @Get()
    async status(@Res() res: Response) {
        const rules = await this.db.trafficRule.findMany({
            where: { kind: 'status', enabled: true },
        });
        const ids = rules
            .map((r) => schema.parse(JSON.parse(r.config)))
            .filter((r) => active(r))
            .flatMap((r) => r.nodes);
        if (!ids.length) return res.sendStatus(404);
        const nodes = await this.db.nodes.findMany({
            where: { uuid: { in: ids } },
            select: { name: true, isConnected: true, isDisabled: true },
            orderBy: { name: 'asc' },
        });
        const escape = (s: string) =>
            s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        res.set('Cache-Control', 'no-store');
        return res
            .type('html')
            .send(
                `<!doctype html><html lang="ru"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="60"><title>Wardwave · Статус</title><style>body{background:#101820;color:#eef;font:18px system-ui;max-width:640px;margin:10vh auto;padding:20px}p{display:flex;justify-content:space-between;border-bottom:1px solid #345;padding:15px 0;gap:12px}b{color:#60e5bc}.down{color:#ffb277}</style><h1>Состояние нод</h1>${nodes.map((n) => '<p>' + escape(n.name) + (n.isConnected && !n.isDisabled ? '<b>В сети</b>' : '<b class="down">Недоступна</b>') + '</p>').join('')}<small>${new Date().toISOString()}</small></html>`,
            );
    }
}
