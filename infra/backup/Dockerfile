FROM restic/restic:0.20.0@sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a AS restic
FROM postgres:16-alpine
COPY --from=restic /usr/bin/restic /usr/local/bin/restic
RUN apk add --no-cache py3-boto3 py3-psycopg2 ca-certificates
